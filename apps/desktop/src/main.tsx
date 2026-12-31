// The Mac app's entry point, and what a browser shows with `make dev-web`. By
// path, not by package name: a git worktree that borrows another checkout's
// node_modules would show that checkout's UI.
import "../../../packages/ui/src/main";
