/**
 * What a workspace is called when nobody named it: its branch, read as the
 * few words it is. "feat/pin-and-drag" is "Pin and drag". The branch itself
 * is still what git knows, and what the row's tooltip and the top bar say.
 */

/**
 * A branch name as a title: what follows its last slash, with dashes and
 * underscores as spaces and a capital first. A name with none of those
 * ("main", a short commit id) is left as it is.
 */
export function branchTitle(branch: string): string {
  if (!/[/_-]/.test(branch)) return branch;
  const leaf = branch.slice(branch.lastIndexOf("/") + 1);
  const words = leaf.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  // "feat/" or "--": nothing to read, so the branch stands as it is.
  if (words === "") return branch;
  return words.charAt(0).toUpperCase() + words.slice(1);
}
