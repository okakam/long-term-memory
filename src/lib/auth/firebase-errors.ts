// Workers-safe: Firebaseの本人確認で使う例外。Workerのweb sessionが投げ、
// `POST /api/auth/session`のhandlerが403と401を見分ける。

export class UnauthorizedFirebaseError extends Error {
  readonly status = 401;

  constructor() {
    super('authentication required');
    this.name = 'UnauthorizedFirebaseError';
  }
}

export class ForbiddenFirebaseError extends Error {
  readonly status = 403;

  constructor() {
    super('email domain is not allowed');
    this.name = 'ForbiddenFirebaseError';
  }
}
