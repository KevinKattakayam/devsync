import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AuthErrorBoundary } from '@/components/auth-error-boundary';

afterEach(cleanup);

it('shows the authentication view when the provider renders successfully', () => {
  render(
    <AuthErrorBoundary>
      <p>Sign-in view</p>
    </AuthErrorBoundary>,
  );

  expect(screen.getByText('Sign-in view')).toBeDefined();
  expect(screen.queryByRole('heading', { name: 'Session Refresh Needed' })).toBeNull();
});

it('offers the same-origin POST reset and keeps provider details out of the rendered error', () => {
  const reason = 'Synthetic provider diagnostic';
  vi.spyOn(console, 'error').mockImplementation(() => {});
  function BrokenAuthenticationView(): never {
    throw new Error(reason);
  }

  render(
    <AuthErrorBoundary>
      <BrokenAuthenticationView />
    </AuthErrorBoundary>,
  );

  expect(screen.getByRole('heading', { name: 'Session Refresh Needed' })).toBeDefined();
  expect(screen.queryByText(reason)).toBeNull();
  const submit = screen.getByRole('button', { name: 'Reset & Open Clean Sign In' });
  expect(submit.getAttribute('type')).toBe('submit');
  const form = submit.closest('form');
  expect(form?.getAttribute('method')).toBe('post');
  expect(form?.getAttribute('action')).toBe('/api/auth/reset?redirect=/login');
});
