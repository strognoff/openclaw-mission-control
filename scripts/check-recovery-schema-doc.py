#!/usr/bin/env python3
"""Check that docs/recovery-schema.md agrees with the shipped contract.

The doc is what Orion hands to the other three bots. If it disagrees
with the code, a peer bot writes to a contract that is not the one
being enforced - so this is a correctness check, not a style check.
"""

import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent

doc = (ROOT / "docs" / "recovery-schema.md").read_text()
ts_allow = (ROOT / "packages/shared/src/recovery-allowlist.ts").read_text()
ts_norm = (ROOT / "packages/shared/src/recovery-normalise.ts").read_text()
py = (ROOT / "packages/collector/python/remote_snapshot_readonly.py").read_text()

fails = []


def ts_job_ids():
    block = re.search(r"RECOVERY_JOB_IDS = \[(.*?)\]", ts_allow, re.S).group(1)
    return re.findall(r'"([^"]+)"', block)


def ts_job_labels():
    block = re.search(
        r"RECOVERY_JOB_LABELS: Record<RecoveryJobId, string> = \{(.*?)\n\};",
        ts_allow,
        re.S,
    ).group(1)
    return dict(re.findall(r'"([^"]+)":\s*"([^"]+)"', block))


def py_vocab(const):
    # The vocabularies are single-line tuples. A multi-line match would
    # greedily swallow the rest of the file.
    m = re.search(rf"^{const} = \(([^)]*)\)$", py, re.M)
    if not m:
        raise SystemExit(f"could not find {const} in the Python reader")
    return re.findall(r'"([^"]+)"', m.group(1))


ids = ts_job_ids()
labels = ts_job_labels()

# The doc's allowlist table rows look like:  | `df-pm` | Dark Brief ... |
row_re = re.compile(r"^\|\s*`([a-z0-9-]+)`\s*\|\s*([^|]+?)\s*\|\s*$", re.M)
doc_rows = {m.group(1): m.group(2).strip() for m in row_re.finditer(doc)}

for jid in ids:
    if jid not in doc_rows:
        fails.append(f"jobId {jid} is in the code but missing from the doc table")
    elif doc_rows[jid] != labels[jid]:
        fails.append(
            f"label mismatch for {jid}: doc={doc_rows[jid]!r} code={labels[jid]!r}"
        )

for jid in doc_rows:
    if jid not in ids:
        fails.append(f"doc table lists jobId {jid}, which is not in the code allowlist")

# The digest shape must be quoted exactly as enforced.
digest_src = re.search(r"RECOVERY_INCIDENT_DIGEST_RE = /\^(.*?)\$/", ts_allow, re.M)
if digest_src:
    shape = digest_src.group(1)
    if shape not in doc:
        fails.append(f"digest shape {shape!r} from the code is not quoted in the doc")
else:
    fails.append("could not find the digest regex in the code")

py_digest = re.search(r'_RECOVERY_DIGEST_RE = re\.compile\(r"\^(.*?)\$"\)', py)
if digest_src and py_digest and py_digest.group(1) != digest_src.group(1):
    fails.append("TS and Python digest regexes already differ")

# Every vocabulary value must be documented.
for const in (
    "RECOVERY_PHASES",
    "RECOVERY_STATUSES",
    "RECOVERY_CLASSES",
    "RECOVERY_CAUSES",
    "RECOVERY_TERMINAL_STATUSES",
    "RECOVERY_ACTIVE_STATUSES",
):
    for value in py_vocab(const):
        if value not in doc:
            fails.append(f"{const} value {value!r} is not in the doc")

# The strict UTC shape must be documented.
utc_src = re.search(r"/\^(\\d\{4\}.*?\$)/", ts_norm)
if utc_src:
    if utc_src.group(1) not in doc:
        fails.append("the strict UTC timestamp shape is not quoted in the doc")
else:
    fails.append("could not find the UTC regex in the TS normaliser")

print(f"job ids in code : {len(ids)}")
print(f"job ids in doc  : {len(doc_rows)}")
print()
if fails:
    print("MISMATCHES:")
    for f in fails:
        print("  -", f)
    sys.exit(1)
print("OK: the doc agrees with the shipped TS allowlist and the Python vocabularies.")
