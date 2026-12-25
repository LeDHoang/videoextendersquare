import { useRef, useState, type ComponentRef } from 'react';
import type { TextInput, TextInputProps } from 'react-native';

import { ApiError } from '@/api/client';
import { errorText } from '@/ui';

// The limits of server/social/auth.py (validate_username, validate_password).
export const USERNAME_MAX = 30;
const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 128;

type Check = string | null;

export function checkEmail(value: string): Check {
  if (!value.trim()) return 'Enter your email address.';
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()) ? null : 'Enter an address like name@example.com.';
}

export function checkUsername(value: string): Check {
  if (!value) return 'Choose a username.';
  if (/[^a-z0-9_]/.test(value)) return 'Use only letters a to z, numbers and underscores.';
  return value.length < 3 ? 'Use at least 3 characters.' : null;
}

export function checkNewPassword(value: string): Check {
  if (!value) return 'Choose a password.';
  return value.length < PASSWORD_MIN ? `Use at least ${PASSWORD_MIN} characters.` : null;
}

/** For a new password: iOS suggests one that the server accepts. */
export const newPassword = {
  secret: true,
  hint: `At least ${PASSWORD_MIN} characters.`,
  autoComplete: 'new-password',
  passwordRules: `minlength: ${PASSWORD_MIN}; maxlength: ${PASSWORD_MAX};`,
  maxLength: PASSWORD_MAX,
} as const;

/** What to tell about a refused sign-in, sign-up or reset. */
export function authText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 429) {
      const minutes = Math.ceil((error.retryAfter ?? 0) / 60);
      return `Too many tries. Wait ${minutes > 1 ? `${minutes} minutes` : 'a minute'}, then try again.`;
    }
    // The server's words are about reloading a web page.
    if (error.code === 'BOT_CHECK_FAILED') return 'The bot check did not go through. Do it once more, then try again.';
  }
  return errorText(error);
}

type FormOptions<Name extends string> = {
  /** The fields, in the order the keyboard's Next key follows. */
  names: readonly Name[];
  initial?: Partial<Record<Name, string>>;
  /** What is wrong with what was typed, next to its field. */
  check: (values: Record<Name, string>) => Partial<Record<Name, Check>>;
  /** Sends it. An ApiError about one of the fields shows at that field, any other as `error`. */
  send: (values: Record<Name, string>) => Promise<void>;
};

/** A field complains after it was left or the form was sent, never while its first characters are typed. */
export function useForm<Name extends string>({ names, initial, check, send }: FormOptions<Name>) {
  const [values, setValues] = useState(() => Object.fromEntries(names.map((name) => [name, initial?.[name] ?? ''])) as Record<Name, string>);
  const [left, setLeft] = useState<Partial<Record<Name, boolean>>>({});
  const [refused, setRefused] = useState<{ name: Name; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputs = useRef<Partial<Record<Name, ComponentRef<typeof TextInput> | null>>>({});
  const wrong = check(values);

  const focus = (name: Name) => inputs.current[name]?.focus();
  const set = (name: Name, value: string) => {
    setValues((now) => ({ ...now, [name]: value }));
    setRefused(null);
    setError(null);
  };
  const leave = (name: Name, was = true) => setLeft((now) => ({ ...now, [name]: was }));

  const submit = async () => {
    if (busy) return;
    names.forEach((name) => leave(name));
    const first = names.find((name) => wrong[name]);
    if (first) return focus(first);
    setBusy(true);
    setError(null);
    try {
      await send(values);
    } catch (thrown) {
      const name = names.find((known) => thrown instanceof ApiError && thrown.field === known);
      if (name) {
        setRefused({ name, text: authText(thrown) });
        focus(name);
      } else {
        setError(authText(thrown));
      }
    } finally {
      setBusy(false);
    }
  };

  const bind = (name: Name) => {
    const next = names[names.indexOf(name) + 1];
    return {
      ref: (input: ComponentRef<typeof TextInput> | null) => void (inputs.current[name] = input),
      value: values[name],
      onChangeText: (value: string) => set(name, value),
      onBlur: () => {
        if (values[name]) leave(name);
      },
      error: refused?.name === name ? refused.text : left[name] ? wrong[name] : null,
      returnKeyType: next ? 'next' : 'go',
      submitBehavior: next ? 'submit' : 'blurAndSubmit',
      onSubmitEditing: () => (next ? focus(next) : void submit()),
    } satisfies TextInputProps & Record<string, unknown>;
  };

  return { values, set, bind, focus, leave, submit, busy, error, setError };
}
