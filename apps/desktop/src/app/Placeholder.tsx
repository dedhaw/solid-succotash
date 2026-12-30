/** Shown by a feature slot until its pull request lands. */
export function Placeholder({ name }: { name: string }) {
  return (
    <div className="placeholder">
      <strong>{name}</strong>
      <span>Not built yet.</span>
    </div>
  );
}
