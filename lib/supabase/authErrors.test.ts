import { describe, expect, it } from 'vitest';
import { authErrorMessage } from './authErrors';

describe('authErrorMessage', () => {
  it('does not disclose whether an account exists for invalid credentials', () => {
    expect(authErrorMessage({ code: 'invalid_credentials' })).toBe(
      'The email or password is incorrect. Check both fields and try again.',
    );
  });

  it('provides recovery guidance for verification and rate limits', () => {
    expect(authErrorMessage({ code: 'email_not_confirmed' })).toContain('Confirm your email');
    expect(authErrorMessage({ status: 429 })).toContain('Wait a few minutes');
  });

  it.each([
    { code: 'otp_disabled', message: 'Signups not allowed for otp' },
    { code: 'otp_signup_disabled' },
  ])('directs callers with an unlinked phone to email sign-in and phone verification', error => {
    expect(authErrorMessage(error)).toBe(
      'This mobile number isn’t set up for voice-call sign-in. Please sign in with email, then update and verify your mobile number in Account & privacy → Sign-in methods.',
    );
  });

  it('keeps the generic message when one-time sign-in is unavailable', () => {
    expect(authErrorMessage({ code: 'otp_disabled' })).toContain('temporarily unavailable');
  });

  it('handles network failures and hides unknown internal messages', () => {
    expect(authErrorMessage(new TypeError('Network request failed'))).toContain('internet connection');
    expect(authErrorMessage({ message: 'sensitive internal detail' }, 'Please try again.')).toBe('Please try again.');
  });
});
