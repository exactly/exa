import type { ErrorCode } from "./server";

const routeErrors: Partial<Record<ErrorCode, string>> = {
  "route in review": "Your bank details are under review. Try again later.",
  "route on hold": "These bank details can't be used. Contact support.",
};

export default routeErrors;
