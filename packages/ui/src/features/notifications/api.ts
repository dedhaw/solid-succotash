import { api } from "../../lib/daemon";
import type { History, Notification, Settings, SettingsPatch } from "./types";

export const getHistory = () => api<History>("/api/notify");
export const clearHistory = () => api<void>("/api/notify", { method: "DELETE" });
export const markAllRead = () => api<{ marked: number }>("/api/notify/read", { method: "POST" });
export const getSettings = () => api<Settings>("/api/notify/settings");
export const updateSettings = (patch: SettingsPatch) =>
  api<Settings>("/api/notify/settings", { method: "PATCH", body: patch });
export const sendTest = () => api<Notification>("/api/notify/test", { method: "POST" });
