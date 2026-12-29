#!/usr/bin/env python3
"""Sequential, fail-fast recovery runs on the local Linux fixture host."""

import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import signal
import subprocess
import time


def readings():
    def values(path):
        return {line.split()[0].rstrip(":"): int(line.split()[1])
                for line in Path(path).read_text().splitlines()}

    memory = values("/proc/meminfo")
    swap = values("/proc/vmstat")
    pressure = {
        resource: {
            line.split()[0]: float(line.split()[1].split("=")[1])
            for line in Path(f"/proc/pressure/{resource}").read_text().splitlines()
        }
        for resource in ("memory", "cpu", "io")
    }
    return {
        "time": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "availableKiB": memory["MemAvailable"],
        "swapFreeKiB": memory["SwapFree"],
        "swapInPages": swap["pswpin"],
        "swapOutPages": swap["pswpout"],
        "pressureAvg10": pressure,
        "load": os.getloadavg(),
    }


def stop(process):
    if process.poll() is not None:
        return
    os.killpg(process.pid, signal.SIGTERM)
    try:
        process.wait(timeout=10)
    except subprocess.TimeoutExpired:
        os.killpg(process.pid, signal.SIGKILL)
        process.wait()


def persist(path, data):
    path.write_text(json.dumps(data, indent=2) + "\n")


def disk_headroom(output):
    return {
        str(path): shutil.disk_usage(path).free
        for path in (Path.cwd(), Path("/tmp"), output)
    }


def repetition_plan(benchmark, quiet_runs, loaded_runs):
    return [("benchmark", 1)] if benchmark else [("quiet", quiet_runs), ("loaded", loaded_runs)]


def run(root, mode, number, disk_reserve):
    output = root / f"{mode}-{number}"
    output.mkdir()
    before = {**readings(), "freeDiskBytes": disk_headroom(output)}
    paths = {
        "E2E_PLAYWRIGHT_OUTPUT_DIR": str(output / "playwright"),
        "E2E_RECOVERY_OUTPUT_DIR": str(output / "fixture"),
        "E2E_RECOVERY_FAIL_FAST": "1",
    }
    target = "recovery"
    if mode == "benchmark":
        paths.update({"E2E_CHROMIUM_PATH": "/usr/bin/google-chrome",
                      "E2E_BENCHMARK_LAG_MS": "0",
                      "E2E_BENCHMARK_OUTPUT": str(output / "fixture")})
        target = "collaboration-benchmark"
    chrome = subprocess.check_output(["/usr/bin/google-chrome", "--version"], text=True).strip() if mode == "benchmark" else None
    command = ["node", "tools/ci/browser.mjs", target]
    record = {
        "mode": mode,
        "revision": subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip(),
        "trackedChangesSha256": hashlib.sha256(subprocess.check_output(["git", "diff", "HEAD"])).hexdigest(),
        "seed": None,
        "plannedRepeatedEdits": 70 if mode != "benchmark" else None,
        "schedule": "existing benchmark schedule" if mode == "benchmark" else "fixed edit-pair order; browser and OS scheduling uncontrolled",
        "environmentOverrides": paths,
        "chrome": chrome,
        "command": shlex.join(command),
        "loadCommands": ["timeout 180s nice -n 10 yes > /dev/null"] * 2 if mode == "loaded" else [],
        "maximumSeconds": 360,
        "minimumFreeDiskBytes": disk_reserve,
        "readings": [before],
    }
    if (min(before["freeDiskBytes"].values()) < disk_reserve
            or before["availableKiB"] < 2400 * 1024
            or before["pressureAvg10"]["memory"]["full"] >= 2
            or (mode == "benchmark" and chrome != "Google Chrome 159.0.8154.58")):
        record["result"] = "admission-denied"
        persist(output / "run.json", record)
        return False
    workload = []
    process = None
    try:
        if mode == "loaded":
            for _ in range(2):
                workload.append(subprocess.Popen(
                    ["timeout", "180s", "nice", "-n", "10", "yes"],
                    stdout=subprocess.DEVNULL, start_new_session=True,
                ))
        environment = {**os.environ, **paths}
        if mode != "benchmark":
            environment.pop("E2E_CHROMIUM_PATH", None)
        with (output / "browser.log").open("w") as log:
            process = subprocess.Popen(command, env=environment, stdout=log,
                                       stderr=subprocess.STDOUT, start_new_session=True)
            start = time.monotonic()
            previous = before
            while process.poll() is None:
                time.sleep(5)
                current = {**readings(), "freeDiskBytes": disk_headroom(output)}
                record["readings"].append(current)
                swap_out = (current["swapOutPages"] - previous["swapOutPages"]) * os.sysconf("SC_PAGE_SIZE")
                previous = current
                if (min(current["freeDiskBytes"].values()) < disk_reserve
                        or current["availableKiB"] < 768 * 1024
                        or current["pressureAvg10"]["memory"]["full"] >= 10
                        or swap_out >= 64 * 1024 * 1024):
                    record["result"] = "resource-stop"
                    record["stopSample"] = {**current, "swapOutBytesSincePreviousSample": swap_out}
                    break
                if time.monotonic() - start >= record["maximumSeconds"]:
                    record["result"] = "deadline-stop"
                    break
    finally:
        if process is not None:
            stop(process)
            record["browserExitCode"] = process.returncode
        for task in workload:
            stop(task)
        record["readings"].append({**readings(), "freeDiskBytes": disk_headroom(output)})
        persist(output / "run.json", record)

    if mode != "benchmark" and (output / "fixture" / "local-edits.json").exists():
        audit = ["node", "backend/testing/audit-recovery-operations.mjs", str(output / "fixture")]
        with (output / "audit.json").open("w") as result, (output / "audit.stderr").open("w") as error:
            record["auditExitCode"] = subprocess.run(audit, stdout=result, stderr=error, timeout=20).returncode
        record["auditCommand"] = shlex.join(audit)
    passed = record["browserExitCode"] == 0 and (mode == "benchmark" or record.get("auditExitCode") == 0)
    record.setdefault("result", "passed" if passed else "failed")
    persist(output / "run.json", record)
    print(f"{mode}-{number}: {record['result']}", flush=True)
    return record["result"] == "passed"


def main():
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("directory", type=Path)
    args.add_argument("--benchmark", action="store_true")
    args.add_argument("--quiet-runs", type=int, default=3, choices=range(1, 4))
    args.add_argument("--loaded-runs", type=int, default=5, choices=range(1, 6))
    args.add_argument("--min-free-disk-gib", type=int, default=0)
    options = args.parse_args()
    if options.min_free_disk_gib < 0:
        args.error("--min-free-disk-gib must be non-negative")
    disk_reserve = options.min_free_disk_gib * 1024 ** 3
    output = options.directory.resolve()
    output.mkdir()
    modes = repetition_plan(options.benchmark, options.quiet_runs, options.loaded_runs)
    for mode, limit in modes:
        for number in range(1, limit + 1):
            if not run(output, mode, number, disk_reserve):
                return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
