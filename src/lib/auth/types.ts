export type AuthFieldErrors = {
  fullName?: string[];
  email?: string[];
  password?: string[];
  role?: string[];
  terms?: string[];
};

export type AuthFormState = {
  message?: string;
  fieldErrors?: AuthFieldErrors;
  confirmationEmail?: string;
};

export const initialAuthState: AuthFormState = {};

export type ConfirmationFormState = {
  message?: string;
  fieldErrors?: Pick<AuthFieldErrors, "email">;
  retryAfterSeconds?: number;
};

export const initialConfirmationState: ConfirmationFormState = {};

export type PasswordResetFormState = {
  message?: string;
  fieldErrors?: { password?: string[]; confirmPassword?: string[] };
  needsNewLink?: boolean;
};

export const initialPasswordResetState: PasswordResetFormState = {};
