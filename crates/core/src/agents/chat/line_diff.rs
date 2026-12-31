//! The changed lines between two versions of a file, for an agent that gives
//! both and no patch.

/// Unchanged lines shown around a change.
const CONTEXT: usize = 3;
/// Above this many pairs of lines, what lies between the first and the last
/// change counts as changed: comparing all of it would take too long.
const MAX_PAIRS: usize = 4_000_000;

/// Where it starts before and after, from 1, and its lines with their signs.
pub(super) type Hunk = (u32, u32, Vec<String>);

/// The hunks that turn `old` into `new`, and how many lines they add and
/// remove.
pub(super) fn hunks(old: &str, new: &str) -> (Vec<Hunk>, u32, u32) {
    let (old, new): (Vec<&str>, Vec<&str>) = (old.lines().collect(), new.lines().collect());
    let lines = signed(&old, &new);
    let changed: Vec<usize> = (0..lines.len()).filter(|at| lines[*at].0 != ' ').collect();
    let count = |sign: char| lines.iter().filter(|(one, _)| *one == sign).count() as u32;
    let mut hunks = Vec::new();
    // How many lines of each version come before `seen`.
    let (mut seen, mut before, mut after) = (0, 0, 0);
    let mut at = 0;
    while at < changed.len() {
        let first = changed[at].saturating_sub(CONTEXT);
        while at + 1 < changed.len() && changed[at + 1] - changed[at] <= 2 * CONTEXT + 1 {
            at += 1;
        }
        let end = (changed[at] + CONTEXT + 1).min(lines.len());
        for (sign, _) in &lines[seen..first] {
            before += u32::from(*sign != '+');
            after += u32::from(*sign != '-');
        }
        seen = first;
        hunks.push((
            before + 1,
            after + 1,
            lines[first..end]
                .iter()
                .map(|(sign, line)| format!("{sign}{line}"))
                .collect(),
        ));
        at += 1;
    }
    (hunks, count('+'), count('-'))
}

/// All lines of both, each with its sign: ` `, `-` or `+`.
fn signed<'a>(old: &[&'a str], new: &[&'a str]) -> Vec<(char, &'a str)> {
    let start = old.iter().zip(new).take_while(|(a, b)| a == b).count();
    let (rest_old, rest_new) = (&old[start..], &new[start..]);
    let ends = rest_old.iter().rev().zip(rest_new.iter().rev());
    let end = ends.take_while(|(a, b)| a == b).count();
    let (a, b) = (
        &rest_old[..rest_old.len() - end],
        &rest_new[..rest_new.len() - end],
    );
    let mut lines: Vec<(char, &str)> = old[..start].iter().map(|line| (' ', *line)).collect();
    let (mut i, mut j) = (0, 0);
    if a.len().saturating_mul(b.len()) <= MAX_PAIRS {
        // `common[i][j]`: how many lines `a[i..]` and `b[j..]` have in common.
        let width = b.len() + 1;
        let mut common = vec![0u32; (a.len() + 1) * width];
        for i in (0..a.len()).rev() {
            for j in (0..b.len()).rev() {
                common[i * width + j] = if a[i] == b[j] {
                    common[(i + 1) * width + j + 1] + 1
                } else {
                    common[(i + 1) * width + j].max(common[i * width + j + 1])
                };
            }
        }
        while i < a.len() && j < b.len() {
            if a[i] == b[j] {
                lines.push((' ', a[i]));
                (i, j) = (i + 1, j + 1);
            } else if common[(i + 1) * width + j] >= common[i * width + j + 1] {
                lines.push(('-', a[i]));
                i += 1;
            } else {
                lines.push(('+', b[j]));
                j += 1;
            }
        }
    }
    lines.extend(a[i..].iter().map(|line| ('-', *line)));
    lines.extend(b[j..].iter().map(|line| ('+', *line)));
    lines.extend(rest_old[rest_old.len() - end..].iter().map(|l| (' ', *l)));
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn far_changes_are_hunks_of_their_own() {
        let old: String = (1..=30).map(|n| format!("line {n}\n")).collect();
        let new = old
            .replace("line 2\n", "two\n")
            .replace("line 28\n", "line 28\nmore\n");
        let (hunks, added, removed) = hunks(&old, &new);
        assert_eq!((added, removed), (2, 1));
        assert_eq!(hunks.len(), 2);
        assert_eq!((hunks[0].0, hunks[0].1), (1, 1));
        assert_eq!(hunks[0].2[..3], [" line 1", "-line 2", "+two"]);
        assert_eq!((hunks[1].0, hunks[1].1), (26, 26));
        assert_eq!(hunks[1].2[2..4], [" line 28", "+more"]);
    }

    #[test]
    fn nothing_changed_and_everything_changed() {
        assert_eq!(hunks("a\nb\n", "a\nb\n"), (vec![], 0, 0));
        assert_eq!(hunks("", "a\n").0, [(1, 1, vec!["+a".to_string()])]);
        let (all, added, removed) = hunks("a\nb\n", "c\n");
        assert_eq!(all[0].2, ["-a", "-b", "+c"]);
        assert_eq!((added, removed), (1, 2));
    }

    #[test]
    fn a_huge_change_is_still_told() {
        let many = |word: &str| {
            (0..3000)
                .map(|n| format!("{word} {n}\n"))
                .collect::<String>()
        };
        let (_, added, removed) = hunks(&many("a"), &many("b"));
        assert_eq!((added, removed), (3000, 3000));
    }
}
