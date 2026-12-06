export type ErrorCode =
  | "unauthorized"
  | "validation"
  | "not_found"
  | "insufficient_funds"
  | "already_owned"
  | "not_owned"
  | "already_claimed"
  | "username_taken"
  | "self_friend"
  | "already_friends"
  | "forbidden";

const STATUS: Record<ErrorCode, number> = {
  unauthorized: 401,
  validation: 400,
  not_found: 404,
  insufficient_funds: 409,
  already_owned: 409,
  not_owned: 409,
  already_claimed: 409,
  username_taken: 409,
  self_friend: 400,
  already_friends: 409,
  forbidden: 403,
};

export class ApiError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message: string = code,
  ) {
    super(message);
    this.status = STATUS[code];
  }
}
