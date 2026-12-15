import { timestampInSeconds } from "@sentry/core";

const origin = Object.getOwnPropertyDescriptor(performance, "timeOrigin");
if (performance.timeOrigin && Reflect.defineProperty(performance, "timeOrigin", { configurable: true, value: 0 })) {
  timestampInSeconds(); // HACK sentry on date now until @sentry/react-native 8.38 (sentry-react-native#7168)
  if (origin) Reflect.defineProperty(performance, "timeOrigin", origin);
  else Reflect.deleteProperty(performance, "timeOrigin");
}
