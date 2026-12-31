import { useEffect } from "react";
import { ConnectScreen } from "./ConnectScreen";
import { followKeyboard } from "./keyboard";

/** What the phone needs for as long as the main window lives. */
export function Background() {
  useEffect(followKeyboard, []);
  return <ConnectScreen />;
}
