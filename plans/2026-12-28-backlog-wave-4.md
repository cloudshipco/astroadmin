# Backlog wave 4

Status: RELEASED as 1.13.0 (pull request #107). The decisions left open below for #46, #47 and #51 were then made and built in 1.14.0 (#108). 1.14.1 (#109) updated dependencies and took the sign-in page's script off a CDN. Every hosted editor runs 1.14.1 since 2027-01-01.

Six lanes in their own worktrees, merged by one coordinator, then three fresh
reviewers and four fix lanes.

## Done

| Issue | Result |
|---|---|
| #105 | Uploads, and changed media at Publish/Commit, lose location, serial numbers and owner. `images.stripLocation: false` turns it off |
| #95 | Not a flaky test: a double removal of the upload folder could end the server |
| #106 | Single-entry collections offer no "+ New" or Delete; the server refuses both |
| #99, #100, #60 | "Choose..." on new enums; blocks inside cards work; plain-language warnings |
| #97, #98, #102 | A failed git config read stops the publish; "nothing to commit" first; counts come from git |
| #92 | The check's worktree shares a top directory with the checkout, replacing the `.astro` copying |
| #101 | The upstream record is kept by name and URL. Ref tampering stays a limit (#93) |
| #91, #96 | Library originals stay out of `_astro/` (static builds with the integration); suffixes handled |
| #27 | The preview allows its own host. Needs the changed `nixos/` module on hosted boxes |
| #85 | Object-shaped `file()` JSON can be edited. YAML/TOML of that shape is refused |
| #61 part 2 | Schemas are parsed with the zod the site's Astro uses |
| #66 (part) | Nested dates, null rows, unrendered keys, synchronous fs in the parser |
| #63 (part) | doctor-publish's temp directory; docs use the installed doctor |
| #94, #49 | Shared check helper; parallel runner; a CI workflow (never yet run on GitHub) |

Found by the reviews and fixed, all present in 1.12.3: number-like field names
saved as an array of nulls; an undeclared `<image>_alt` dropped by a title
edit; undeclared keys lost in nested objects; a quoted date that could not be
repaired; `z.boolean().default(true)` starting as false; a CRLF JSON file
rewritten by one edit; Edit and Delete on the wrong card after a reorder; two
schema parses in one millisecond sharing a temporary file.

## Second review (2026-12-29, Codex gpt-6.3-astra, three areas)

30 findings, all confirmed: 27 fixed, 3 documented as limits (disguised photo
encodings, deploys that bypass git, server-rendered pages without `public/`).
Beyond single bugs it changed four decisions:

- Photo locations are best effort for what cameras, phones, drones and common
  software write. Disguised encodings are out of scope, and the docs say so.
- The admin deletes only files it recorded as its own, never by name.
- Dates in lists are no longer matched to rows by similarity.
- A `file()` collection has no translations; an entry whose root the form
  cannot hold is read-only; a row cannot be dragged into another list.

## Third check (2026-12-29, the same reviewers, the fixes only)

17 findings: 15 fixed. One was serious and new in the second round's fixes: a
branch switched on the server during a publish could be pushed to `main`.
Left: numbers above 2^53 in two rows edited and swapped in one save (as in
1.12.3), and videos of more than 65,536 pieces (a "not checked" warning).

The first publish after upgrading knows nothing of the remote by its URL yet,
so a commit force-pushed away just before it can come back that once.

## Drag on simple lists

The "Drag to reorder" handle on inline lists never did anything. It now moves
the row, by the handle only, since the row itself is text boxes.

## Defaults the owner may reverse

- #105: an upload is refused only on evidence of a location that cannot be
  removed; a publish warns and goes on. Place names and most maker notes go too.
- #85: YAML is refused rather than rewritten without its comments.
- CI runs a newer Bun (1.4.5) than 1.3.4, where a large upload to a bare
  express + multer server sometimes hangs.

## Before a release

- Try photos straight from a phone: only made or tool-written files were used.
- Evaluate the `nixos/` change with Nix.
- The first check after upgrading re-encodes every rendered library image
  once. A large library could reach the publish time limit; a retry resumes.

## Open

- Decisions: #46, #47, #51's fetch policy, #54's host API, #62/#74.
- #93, #50, #52: hosted hardening, with the server configuration.
- #75: 8 of Astro's 30 audit rules are selector-only; needs parse5 and
  css-select as new dependencies.
- Not filed: Astro under Bun can build a page (a package needing
  `noExternal`) that fails under Node; a schema key containing a dot is read as
  a path; CRLF markdown is rewritten as LF; JSON with a BOM cannot be opened;
  `z.array(z.enum())` renders as text boxes; a new entry writes `''` for
  required strings inside an untouched optional object.
