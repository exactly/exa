import React, { useEffect } from "react";

import { Redirect, useLocalSearchParams } from "expo-router";

import { visit } from "../../utils/apps";

export default function Link() {
  const { uri } = useLocalSearchParams<{ uri?: string | string[] }>();
  const link = Array.isArray(uri) ? uri[0] : uri;
  useEffect(() => {
    if (link) visit(link);
  }, [link]);
  return <Redirect href="/(main)/(home)" />;
}
