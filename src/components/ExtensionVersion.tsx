import { useId, useState } from "react";
import type { IntegrationStatus } from "../types";
import { extensionLabel, extensionVersionMessage, isOlderStoreVersion } from "../versions";

/** 表示中の版は最後に通信した拡張のもの。ストアでの公開状況は問い合わせない。 */
export function ExtensionVersion({ state }: { state: IntegrationStatus }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  if (!isOlderStoreVersion(state)) return <>{extensionLabel(state)}</>;
  const message = extensionVersionMessage(state.expectedExtensionVersion, state.extensionVersion, state.extensionSource);
  return (
    <>
      {extensionLabel(state)}{" "}
      <button
        type="button"
        className="icon-button"
        style={{ width: 22, height: 22, verticalAlign: "middle" }}
        title={message}
        aria-label="ストア版の更新について"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        <strong aria-hidden="true">i</strong>
      </button>
      <span id={id} className="meta" hidden={!open}><br />{message}</span>
    </>
  );
}
