import React from "react";

import Pay from "../../../components/qr/Pay";
import Panel from "../../../components/shared/Panel";
import usePose from "../../../utils/usePose";

export default function PayRoute() {
  if (!usePose()) return <Pay />;
  return (
    <Panel docked>
      <Pay />
    </Panel>
  );
}
