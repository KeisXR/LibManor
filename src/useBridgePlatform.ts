import { useEffect, useState } from "react";
import { libmanorMigration, type LibmanorBridgePlatform } from "./api";

// This only checks the installed build. Even when automatic checks are disabled,
// bridge users should be able to discover the migration without a network request.
export function useBridgePlatform() {
  const [platform, setPlatform] = useState<LibmanorBridgePlatform>(null);
  useEffect(() => {
    let active = true;
    void libmanorMigration.bridgePlatform().then((value) => {
      if (active && (value === "windows" || value === "macos")) setPlatform(value);
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);
  return platform;
}
