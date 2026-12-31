import { useEffect } from "react";
import { ConnectScreen } from "./ConnectScreen";
import { useTrayGivesWay } from "./drawer";
import { followKeyboard } from "./keyboard";

/** What the phone needs for as long as the main window lives. */
export function Background() {
  useEffect(followKeyboard, []);
  useTrayGivesWay();
  return <ConnectScreen />;
}
