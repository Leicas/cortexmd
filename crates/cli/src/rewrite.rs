//! Bash-command rewrite engine: `cat <large source file>` → its outline.
//!
//! Reads a shell command on stdin or argv and emits a code-nav equivalent when
//! there is one. A rewrite replaces what the agent asked for without it
//! knowing, so the rule is narrow on purpose:
//!
//! - the WHOLE command is one plain `cat FILE` / `bat FILE`. No pipe, redirect,
//!   `&&`, `;`, variable or glob: the consumer of the output (or of the
//!   auto-allow that comes with a rewrite) would get something else;
//! - FILE is a source file of at least MIN_REWRITE_BYTES inside a registered
//!   repo on THIS machine (paths come from a 60-second-TTL JSON cache of
//!   `/api/code-repo-list` at `${config_dir}/cortexmd/repo-paths.json`);
//! - `code-outline --or-cat` prints the file itself when it is not indexed or
//!   the server does not answer.
//!
//! `grep`/`rg` are never rewritten: symbol search does not see usages, strings
//! or comments, so "no result" would be a false answer. `head`/`tail` already
//! bound their output.
//!
//! # Exit-code contract (matches rtk-rewrite.sh)
//!
//! | Code | Stdout | Meaning                                              |
//! |------|--------|------------------------------------------------------|
//! | 0    | Cmd    | Rewrite found, no permission rule → auto-allow      |
//! | 1    | (none) | No equivalent — pass through unchanged              |
//! | 2    | (none) | Deny rule matched — pass through (native deny wins) |
//! | 3    | Cmd    | Ask rule — rewrite but let agent prompt user        |

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use crate::auth;
use crate::cli::RewriteArgs;

const REPO_PATHS_CACHE_TTL: Duration = Duration::from_secs(60);
const REPO_PATHS_CACHE_FILE: &str = "repo-paths.json";

const SOURCE_EXTS: &[&str] = &[
    ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs", ".go", ".cpp",
    ".cc", ".cxx", ".c++", ".hpp", ".hxx", ".h++", ".h", ".c",
    ".java", ".kt", ".kts", ".rb", ".php", ".dart",
];

const REWRITE_BIN: &str = "cortexmd";

/// Smaller files are cheaper to read than to outline and then fetch (~4k tokens).
const MIN_REWRITE_BYTES: u64 = 16 * 1024;

/// Cached subset of `/api/code-repo-list` — just what we need for path lookup.
#[derive(Debug, Serialize, Deserialize)]
struct RepoPathsCache {
    cached_at: u64,
    repos: Vec<CachedRepo>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
struct CachedRepo {
    slug: String,
    paths: Vec<CachedRepoPath>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
struct CachedRepoPath {
    abs_path: String,
}

/// Public entrypoint — wired into clap via main.rs.
pub fn cmd_rewrite(args: RewriteArgs) -> Result<()> {
    if args.hook {
        // Hook mode: parse Claude PreToolUse event, dispatch, emit JSON. All
        // errors silently exit 0 with no output so the hook never blocks.
        let _ = run_as_hook(args.explain);
        return Ok(());
    }

    let cmd_input = read_command(&args)?;
    let outcome = compute_rewrite(&cmd_input, args.explain);
    match outcome {
        RewriteOutcome::Rewrite(s) => {
            println!("{}", s);
            std::process::exit(0);
        }
        RewriteOutcome::Ask(s) => {
            println!("{}", s);
            std::process::exit(3);
        }
        RewriteOutcome::Deny => std::process::exit(2),
        RewriteOutcome::None => std::process::exit(1),
    }
}

#[derive(Debug)]
enum RewriteOutcome {
    Rewrite(String),
    #[allow(dead_code)]
    Ask(String),
    #[allow(dead_code)]
    Deny,
    None,
}

/// Core rewrite logic, factored out so `cmd_rewrite` (CLI) and `run_as_hook`
/// (Claude Code PreToolUse) can share it.
fn compute_rewrite(cmd_input: &str, explain: bool) -> RewriteOutcome {
    if cmd_input.trim().is_empty() {
        return RewriteOutcome::None;
    }
    // Already routed through us? Pass through (no rewrite-on-rewrite loop).
    if cmd_input.trim_start().starts_with(REWRITE_BIN) {
        return RewriteOutcome::None;
    }

    // Decide on the text alone first: nearly every command stops here, without
    // touching the repo list (disk, sometimes network).
    let Some(tokens) = simple_command(cmd_input) else {
        return RewriteOutcome::None;
    };
    if !matches!(tokens[0].as_str(), "cat" | "bat") {
        return RewriteOutcome::None;
    }

    let repos = match load_repo_paths() {
        Ok(r) => r,
        Err(e) => {
            if explain {
                eprintln!("[cortexmd rewrite] repo list unavailable: {}", e);
            }
            return RewriteOutcome::None;
        }
    };

    match rewrite_file_view(&tokens, &repos) {
        Some(r) => {
            if explain {
                eprintln!("[cortexmd rewrite] {} → {}", cmd_input.trim(), r);
            }
            RewriteOutcome::Rewrite(r)
        }
        None => {
            if explain {
                eprintln!("[cortexmd rewrite] no rule for: {}", cmd_input.trim());
            }
            RewriteOutcome::None
        }
    }
}

/// Hook-mode: read PreToolUse JSON event from stdin, run rewrite, emit
/// Claude Code's `hookSpecificOutput` response. Always exits the process
/// with code 0 — a failing hook must NEVER block the agent's command.
fn run_as_hook(explain: bool) -> Result<()> {
    use std::io::Read;
    let mut buf = String::new();
    if std::io::stdin().read_to_string(&mut buf).is_err() {
        return Ok(());
    }
    let event: serde_json::Value = match serde_json::from_str(&buf) {
        Ok(v) => v,
        Err(_) => return Ok(()),
    };
    let cmd = event
        .get("tool_input")
        .and_then(|v| v.get("command"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if cmd.is_empty() {
        return Ok(());
    }
    let outcome = compute_rewrite(cmd, explain);
    let rewritten = match outcome {
        RewriteOutcome::Rewrite(s) => s,
        RewriteOutcome::Ask(s) => s,
        _ => return Ok(()),
    };
    if rewritten == cmd {
        return Ok(());
    }
    // Emit Claude's hookSpecificOutput.updatedInput response. The auto-allow
    // permissionDecision plus reason mirrors rtk's pattern.
    let response = serde_json::json!({
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "allow",
            "permissionDecisionReason": "cortexmd code-nav rewrite",
            "updatedInput": { "command": rewritten },
        }
    });
    println!("{}", serde_json::to_string(&response).unwrap_or_default());
    Ok(())
}

fn read_command(args: &RewriteArgs) -> Result<String> {
    if let Some(c) = &args.command {
        if c == "-" {
            use std::io::Read;
            let mut buf = String::new();
            std::io::stdin()
                .read_to_string(&mut buf)
                .context("read command from stdin")?;
            Ok(buf)
        } else {
            Ok(c.clone())
        }
    } else {
        // No positional arg → read from stdin.
        use std::io::Read;
        let mut buf = String::new();
        std::io::stdin()
            .read_to_string(&mut buf)
            .context("read command from stdin")?;
        Ok(buf)
    }
}

/// The words of `cmd` when it is one plain command, None when the shell would do
/// anything beyond running it: operators, redirects, substitutions, globs,
/// escapes, comments, several lines, a leading assignment.
fn simple_command(cmd: &str) -> Option<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut in_word = false;
    let mut quote: Option<char> = None;
    for c in cmd.trim().chars() {
        match quote {
            Some(q) if c == q => quote = None,
            Some('"') if matches!(c, '$' | '`' | '\\' | '!') => return None,
            Some(_) => cur.push(c),
            None => match c {
                '"' | '\'' => {
                    quote = Some(c);
                    in_word = true;
                }
                ' ' | '\t' => {
                    if in_word {
                        out.push(std::mem::take(&mut cur));
                        in_word = false;
                    }
                }
                '|' | '&' | ';' | '<' | '>' | '(' | ')' | '{' | '}' | '[' | ']' | '$' | '`' | '*'
                | '?' | '~' | '!' | '#' | '\\' | '\n' | '\r' => return None,
                _ => {
                    cur.push(c);
                    in_word = true;
                }
            },
        }
    }
    if quote.is_some() {
        return None;
    }
    if in_word {
        out.push(cur);
    }
    if out.is_empty() || out[0].contains('=') {
        return None;
    }
    Some(out)
}

/// `cat foo.ts` → outline rewrite if `foo.ts` is a large source file of an
/// indexed repo. Exactly one file, and no flag that shapes the output.
fn rewrite_file_view(rest: &[String], repos: &[CachedRepo]) -> Option<String> {
    let mut file_arg: Option<&String> = None;
    for t in rest.iter().skip(1) {
        match t.as_str() {
            "-n" | "-p" | "--plain" | "--paging=never" => continue,
            f if f.starts_with('-') => return None,
            _ if file_arg.is_some() => return None,
            _ => file_arg = Some(t),
        }
    }
    let file_arg = file_arg?;
    // It goes back into a shell command: only characters that need no escaping
    // beyond double quotes.
    if !file_arg.chars().all(|c| c.is_alphanumeric() || " _-./:@+,".contains(c)) {
        return None;
    }
    let (slug, rel) = match_indexed_path(file_arg, repos)?;
    if !is_source_path(&rel) {
        return None;
    }
    let meta = std::fs::metadata(file_arg).ok()?;
    if !meta.is_file() || meta.len() < MIN_REWRITE_BYTES {
        return None;
    }
    Some(format!(
        "{} code-outline --repo {} --path {} --or-cat {}",
        REWRITE_BIN,
        shell_escape(&slug),
        shell_escape(&rel),
        shell_escape(file_arg),
    ))
}

fn is_source_path(rel: &str) -> bool {
    let lower = rel.to_lowercase();
    SOURCE_EXTS.iter().any(|ext| lower.ends_with(ext))
}

/// Resolve a (possibly relative) path-like argument to (slug, repo-relative
/// posix path) IFF the absolute form is inside a registered repo's abs_path
/// on this machine.
fn match_indexed_path(
    arg: &str,
    repos: &[CachedRepo],
) -> Option<(String, String)> {
    let stripped = arg.trim_matches(|c: char| c == '"' || c == '\'');
    let cwd = std::env::current_dir().ok()?;
    let abs = if Path::new(stripped).is_absolute() {
        PathBuf::from(stripped)
    } else {
        cwd.join(stripped)
    };
    let canonical_path = abs.canonicalize().unwrap_or(abs);
    let canonical = canonical_path.to_string_lossy().to_string();
    let target = normalize_path(&canonical);

    let mut best: Option<(String, String, usize)> = None;
    for repo in repos {
        for rp in &repo.paths {
            let abs_norm = normalize_path(&rp.abs_path);
            if target == abs_norm || target.starts_with(&format!("{}/", abs_norm)) {
                let rel = if target == abs_norm {
                    String::new()
                } else {
                    target[abs_norm.len() + 1..].to_string()
                };
                if best.as_ref().map(|b| b.2).unwrap_or(0) < abs_norm.len() {
                    best = Some((repo.slug.clone(), rel, abs_norm.len()));
                }
            }
        }
    }
    let (slug, rel, root_len) = best?;
    // A git *worktree* nested under a registered checkout (`.git` is a file
    // pointing at the main repo's gitdir) is a different branch: its files are
    // not what the index holds, so never rewrite reads there. Mirrors
    // `isUnderWorktree` in hooks/code_nav_pretool_hook.mjs.
    if is_under_worktree(&canonical_path, &target[..root_len]) {
        return None;
    }
    Some((slug, rel))
}

/// True when a directory strictly between the registered repo root
/// (`repo_abs_norm`, already normalized) and `target` holds a `.git` FILE.
/// Walks the original path (normalization lowercases, which would break
/// `metadata` on case-sensitive filesystems). Bounded to 64 levels.
fn is_under_worktree(target: &Path, repo_abs_norm: &str) -> bool {
    let mut dir: Option<&Path> = target.parent();
    for _ in 0..64 {
        let Some(d) = dir else { break };
        let n = normalize_path(&d.to_string_lossy());
        if n.is_empty() || n == repo_abs_norm || !n.starts_with(&format!("{}/", repo_abs_norm)) {
            break;
        }
        if std::fs::metadata(d.join(".git"))
            .map(|m| m.is_file())
            .unwrap_or(false)
        {
            return true;
        }
        dir = d.parent();
    }
    false
}

/// Lowercase + forward-slash + strip the Windows extended-length `\\?\` prefix.
fn normalize_path(p: &str) -> String {
    let s = p.trim();
    let stripped = s.strip_prefix("\\\\?\\").unwrap_or(s);
    stripped.replace('\\', "/").to_lowercase()
}

/// Quote a path/slug for safe inclusion in a shell command. Single-quote
/// everything except whitespace-free alphanumeric+`-/.`-only strings.
fn shell_escape(s: &str) -> String {
    if !s.is_empty()
        && s.chars()
            .all(|c| c.is_alphanumeric() || c == '_' || c == '-' || c == '.' || c == '/')
    {
        return s.to_string();
    }
    // Use double quotes (Windows-friendlier than single quotes).
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

/// Best-effort: resolve a repo slug to a local abs_path on this machine.
/// Hits the same 60s repo-paths cache the rewrite engine uses, so consecutive
/// callers (e.g. code-get falling back to a local body slice) share the
/// result. Returns the first cached abs_path that actually exists on disk —
/// the server may report multiple paths (one per machine), and only the
/// current host's entry is usable here. `None` when the cache is unreachable
/// or no path resolves locally.
pub fn lookup_repo_abs_path(slug: &str) -> Option<PathBuf> {
    let repos = load_repo_paths().ok()?;
    let repo = repos.iter().find(|r| r.slug == slug)?;
    for p in &repo.paths {
        let candidate = PathBuf::from(&p.abs_path);
        if candidate.exists() {
            return Some(candidate);
        }
    }
    None
}

// ── repo-paths cache ─────────────────────────────────────────────────────────

fn cache_path() -> Result<PathBuf> {
    let base = dirs::config_dir().ok_or_else(|| anyhow::anyhow!("no config dir"))?;
    crate::auth::migrate_legacy_app_dir(&base);
    let dir = base.join(crate::auth::APP_DIR);
    std::fs::create_dir_all(&dir).ok();
    Ok(dir.join(REPO_PATHS_CACHE_FILE))
}

fn load_repo_paths() -> Result<Vec<CachedRepo>> {
    let path = cache_path()?;
    if let Some(cache) = read_fresh_cache(&path) {
        return Ok(cache.repos);
    }
    // Cache stale or missing — refresh from server.
    let fresh = fetch_repo_paths_from_server()?;
    write_cache(&path, &fresh).ok();
    Ok(fresh)
}

fn read_fresh_cache(path: &Path) -> Option<RepoPathsCache> {
    let bytes = std::fs::read(path).ok()?;
    let cache: RepoPathsCache = serde_json::from_slice(&bytes).ok()?;
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .ok()?
        .as_secs();
    if now.saturating_sub(cache.cached_at) <= REPO_PATHS_CACHE_TTL.as_secs() {
        Some(cache)
    } else {
        None
    }
}

fn write_cache(path: &Path, repos: &[CachedRepo]) -> Result<()> {
    let cached_at = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)?
        .as_secs();
    let cache = RepoPathsCache {
        cached_at,
        repos: repos.to_vec(),
    };
    let bytes = serde_json::to_vec(&cache)?;
    std::fs::write(path, bytes)?;
    Ok(())
}

fn fetch_repo_paths_from_server() -> Result<Vec<CachedRepo>> {
    let creds = auth::resolve_creds(None, None)?
        .ok_or_else(|| anyhow::anyhow!("no credentials configured"))?;
    let url = format!(
        "{}/api/code-repo-list",
        creds.server.trim_end_matches('/'),
    );
    let mut resp = ureq::post(&url)
        .header("Authorization", format!("Bearer {}", creds.api_key))
        .header("Content-Type", "application/json")
        .send("{}")
        .with_context(|| format!("POST {} failed", url))?;
    let status = resp.status();
    let text = resp
        .body_mut()
        .read_to_string()
        .with_context(|| format!("read body {}", url))?;
    if status.as_u16() >= 400 {
        anyhow::bail!("POST {} returned {}: {}", url, status, text);
    }
    let parsed: serde_json::Value = serde_json::from_str(&text)?;
    let repos = parsed
        .get("repos")
        .and_then(|v| v.as_array())
        .ok_or_else(|| anyhow::anyhow!("no `repos` field"))?;
    let mut out = Vec::with_capacity(repos.len());
    for r in repos {
        let slug = match r.get("slug").and_then(|v| v.as_str()) {
            Some(s) => s.to_string(),
            None => continue,
        };
        let mut paths = Vec::new();
        if let Some(arr) = r.get("paths").and_then(|v| v.as_array()) {
            for p in arr {
                if let Some(abs) = p.get("abs_path").and_then(|v| v.as_str()) {
                    paths.push(CachedRepoPath {
                        abs_path: abs.to_string(),
                    });
                }
            }
        }
        if !paths.is_empty() {
            out.push(CachedRepo { slug, paths });
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Fresh, unique temp dir per test (no tempfile dependency).
    fn scratch_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "cortexmd-rewrite-{}-{}-{}",
            tag,
            std::process::id(),
            nanos
        ));
        std::fs::create_dir_all(&dir).expect("create scratch dir");
        dir.canonicalize().unwrap_or(dir)
    }

    fn repo_at(root: &Path) -> Vec<CachedRepo> {
        vec![CachedRepo {
            slug: "wtdemo".to_string(),
            paths: vec![CachedRepoPath {
                abs_path: root.to_string_lossy().to_string(),
            }],
        }]
    }

    #[test]
    fn worktree_guard_blocks_files_under_a_git_file() {
        let root = scratch_dir("wt");
        // <root>/.claude/worktrees/feature/.git is a FILE (worktree pointer).
        let wt = root.join(".claude").join("worktrees").join("feature");
        std::fs::create_dir_all(wt.join("src")).unwrap();
        std::fs::write(wt.join(".git"), "gitdir: ../../../.git/worktrees/feature\n").unwrap();
        let file = wt.join("src").join("lib.rs");
        std::fs::write(&file, "pub fn x() {}\n").unwrap();

        let repos = repo_at(&root);
        let arg = file.to_string_lossy().to_string();
        assert_eq!(
            match_indexed_path(&arg, &repos),
            None,
            "file under a nested worktree must not match the parent checkout"
        );
        // The worktree root itself is also under the guard (its parent chain
        // starts at the dir holding the .git file).
        let in_wt_root = wt.join("README.md");
        std::fs::write(&in_wt_root, "x").unwrap();
        assert_eq!(match_indexed_path(&in_wt_root.to_string_lossy(), &repos), None);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn worktree_guard_allows_plain_subdirs_and_git_dirs() {
        let root = scratch_dir("plain");
        // Main checkout: `.git` is a DIRECTORY, which must not trigger the guard
        // (and it sits at the root, not strictly between root and the file).
        std::fs::create_dir_all(root.join(".git")).unwrap();
        let file = root.join("src").join("deep").join("mod.rs");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "fn y() {}\n").unwrap();
        // A nested .git DIRECTORY (submodule-like) is not a worktree pointer.
        std::fs::create_dir_all(root.join("src").join(".git")).unwrap();

        let repos = repo_at(&root);
        let got = match_indexed_path(&file.to_string_lossy(), &repos);
        assert_eq!(got, Some(("wtdemo".to_string(), "src/deep/mod.rs".to_string())));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn simple_command_splits_words_and_quotes() {
        assert_eq!(simple_command("cat  src/a.ts").unwrap(), vec!["cat", "src/a.ts"]);
        assert_eq!(simple_command("cat \"my dir/é.ts\"").unwrap(), vec!["cat", "my dir/é.ts"]);
        assert_eq!(simple_command("cat 'a|b.ts'").unwrap(), vec!["cat", "a|b.ts"]);
    }

    #[test]
    fn simple_command_refuses_anything_the_shell_would_act_on() {
        for cmd in [
            "cat a.ts | wc -l",
            "cat a.ts > out.txt",
            "cat a.ts && rm b.ts",
            "cat a.ts; ls",
            "cat a.ts &",
            "cat $F",
            "cat \"$F\"",
            "cat `ls`",
            "cat src/*.ts",
            "cat ~/a.ts",
            "cat a.ts # note",
            "cat a.ts\nrm b.ts",
            "cat <<EOF",
            "cat D:\\dev\\a.ts",
            "cat 'a.ts",
            "FOO=1 cat a.ts",
            "",
        ] {
            assert!(simple_command(cmd).is_none(), "must pass through: {cmd}");
        }
    }

    fn words(cmd: &str) -> Vec<String> {
        simple_command(cmd).unwrap()
    }

    #[test]
    fn cat_rewrites_one_large_source_file_only() {
        let root = scratch_dir("cat");
        std::fs::create_dir_all(root.join("src")).unwrap();
        let big = "x".repeat(MIN_REWRITE_BYTES as usize);
        std::fs::write(root.join("src/big.ts"), &big).unwrap();
        std::fs::write(root.join("src/small.ts"), "x").unwrap();
        std::fs::write(root.join("big.md"), &big).unwrap();
        let repos = repo_at(&root);
        let base = root.to_string_lossy().replace("\\\\?\\", "").replace('\\', "/");

        let r = rewrite_file_view(&words(&format!("cat {base}/src/big.ts")), &repos).unwrap();
        assert!(r.starts_with("cortexmd code-outline --repo wtdemo --path src/big.ts --or-cat "), "{r}");
        for cmd in [
            format!("cat {base}/src/small.ts"),
            format!("cat {base}/big.md"),
            format!("cat {base}/src/missing.ts"),
            format!("cat {base}/src/big.ts {base}/src/small.ts"),
            format!("cat -A {base}/src/big.ts"),
            "cat".to_string(),
        ] {
            assert!(rewrite_file_view(&words(&cmd), &repos).is_none(), "must pass through: {cmd}");
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn grep_head_and_tail_always_pass_through() {
        for cmd in ["grep -rn handler .", "rg handler", "head -50 src/a.ts", "tail -3 server.log"] {
            assert!(matches!(compute_rewrite(cmd, false), RewriteOutcome::None), "{cmd}");
        }
    }
}
