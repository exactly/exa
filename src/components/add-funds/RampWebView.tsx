import React, { useCallback, useEffect, useRef } from "react";
import type { SyntheticEvent } from "react";
import { Platform } from "react-native";
import { WebView } from "react-native-webview";

import reportError from "../../utils/reportError";
import useCover from "../../utils/useCover";

export default function RampWebView({
  uri,
  redirectURL,
  onRedirect,
  onError,
}: {
  onError?: () => void;
  onRedirect: (url: string, completed: boolean) => void;
  redirectURL: string;
  uri: string;
}) {
  useCover(true);
  const redirectedRef = useRef(false);
  const handleRedirect = useCallback(
    (url: string, done: boolean) => {
      if (redirectedRef.current) return;
      redirectedRef.current = true;
      onRedirect(url, done);
    },
    [onRedirect],
  );
  const frameRef = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    if (Platform.OS !== "web") return;
    const listener = ({ source, data }: MessageEvent<unknown>) => {
      if (source !== frameRef.current?.contentWindow || typeof data !== "object" || !data || !("name" in data)) return;
      if (data.name === "complete" || data.name === "fail" || data.name === "exit") {
        handleRedirect(redirectURL, data.name === "complete");
        return;
      }
      if (data.name !== "error") return;
      onError?.();
      const error = "error" in data && typeof data.error === "object" && data.error ? data.error : {};
      report(uri, "code" in error ? String(error.code) : "error");
    };
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, [handleRedirect, onError, redirectURL, uri]);
  if (Platform.OS === "web") {
    const widget = new URL(uri);
    const embed = widget.hostname.endsWith(".withpersona.com") && widget.pathname === "/verify"; // cspell:ignore withpersona
    if (embed) {
      widget.pathname = "/widget";
      widget.searchParams.set("iframe-origin", window.location.origin);
    }
    return React.createElement("iframe", {
      ref: frameRef,
      src: embed ? widget.href : uri,
      allow: embed ? "camera; microphone" : undefined,
      style: { flex: 1, border: "none", width: "100%", height: "100%" },
      onLoad: (event: SyntheticEvent<HTMLIFrameElement>) => {
        try {
          const url = event.currentTarget.contentWindow?.location.href;
          if (url?.startsWith(redirectURL)) handleRedirect(url, completed(url));
        } catch {} // eslint-disable-line no-empty -- cross-origin expected
      },
    });
  }
  return (
    <WebView
      source={{ uri }}
      style={{ flex: 1 }}
      onShouldStartLoadWithRequest={(request) => {
        if (request.url.startsWith(redirectURL)) {
          handleRedirect(request.url, completed(request.url));
          return false;
        }
        return true;
      }}
      onError={({ nativeEvent }) => {
        onError?.();
        report(nativeEvent.url, nativeEvent.description);
      }}
      onHttpError={({ nativeEvent }) => {
        onError?.();
        report(nativeEvent.url, nativeEvent.statusCode);
      }}
    />
  );
}

function completed(url: string) {
  try {
    const status = new URL(url).searchParams.get("status");
    return status !== "failed" && status !== "expired" && status !== "declined";
  } catch {
    return true;
  }
}

function report(url: string, cause: number | string) {
  let location: undefined | URL;
  try {
    location = new URL(url);
  } catch {} // eslint-disable-line no-empty -- ios reports an empty url when the first load fails
  reportError(new Error("ramp webview error"), {
    level: "warning",
    contexts: { webview: { host: location?.host, path: location?.pathname, cause } },
  });
}
