#!/usr/bin/env python3
"""Inventory Marrow's production wiring, E2E registrations and recorded runs.

Reachability is a static source estimate. Receiver calls are resolved to visible
methods whose declaring type is reached. Native and embedded-code dispatch
and runtime branches are outside this graph. Counts describe connectivity.

Run artifacts are one JSON object per file. Record a suite after it runs, with
its actual exit code and counts. Imported results use the same schema emitted
by --record. Only the newest result per suite counts, with matching HEAD,
executable digest and suite script digests. Reported run counts are aggregate
evidence and can overlap when one suite invokes another.

An optional manifest e2e-<suite>.json contains {"script_sha256": "...",
"scenarios": ["title", ...]} for the corresponding e2e-<suite>.ts. Its
digest must match the current script. List only that script's own scenarios.
"""

from __future__ import annotations

import argparse
from bisect import bisect_left
from collections import defaultdict
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parent.parent
BINARIES = ("mito", "ribod", "ribo", "marrow_cli")
PUBLIC = ("fn", "struct", "enum", "trait", "effect", "const", "type")
ARTIFACTS = Path(".cache/parity-truth")
TOP_MODULES = 5

IDENTIFIER = r"[A-Za-z_]\w*"
QUALIFIED = rf"{IDENTIFIER}(?:\.{IDENTIFIER})*"
BLOOD_LITERAL = re.compile(
    r'//[^\n]*|/\*.*?\*/|r(?P<hashes>#+)".*?"(?P=hashes)|""".*?"""'
    r'|"(?:[^"\\\n]|\\.)*"|\'(?:[^\'\\\n]|\\.)\'',
    re.S,
)
DECLARATION = re.compile(
    rf"^(?:(pub|priv)[ \t]+)?(?:(?:linear|shareable|extern|opaque)[ \t]+)*"
    rf"(?:(fn|struct|enum|trait|effect|const|type|layer|service)[ \t]+({QUALIFIED})"
    rf"|impl[ \t]+[^\n]+?[ \t]+for[ \t]+({IDENTIFIER})\b|(test|extern)\b)",
    re.M | re.ASCII,
)
REFERENCE = re.compile(rf"\.?{QUALIFIED}", re.ASCII)
METHOD_CALL = re.compile(r"[ \t]*(?:<[^\n(){{}};]{1,90}>)?\s*\(")


def blood_code(source):
    def replace(match):
        value = match[0]
        if value.startswith('"') and not value.startswith('"""') and "${" in value:
            return " " + " ".join(re.findall(r"(?<!\\)\$\{([^{}]*)\}", value)) + " "
        return "\n" * value.count("\n") or " "

    return BLOOD_LITERAL.sub(replace, source)


def index_blood(root):
    namespaces, dependencies, entries = {}, {}, {}
    for manifest in sorted(root.glob("pkg/*/package.blood")):
        package = manifest.parent.name
        source = manifest.read_text()
        name = re.search(r'^\s*name:\s*"([^"]+)"', source, re.M)
        if not name:
            raise ValueError(f"missing package name in {manifest}")
        namespaces[name[1]] = package
        dependencies[package] = re.findall(r'\bDep\s*\{\s*name:\s*"([^"]+)"', source)
        entry = re.search(r'^\s*entry:\s*"([^"]+)"', source, re.M)
        if entry:
            entries[package] = entry[1].removeprefix(name[1] + ".")

    files, symbols, implementations, excluded = {}, {}, defaultdict(list), defaultdict(int)
    for package in dependencies:
        for path in sorted((root / "pkg" / package).rglob("*.blood")):
            if path.name == "package.blood":
                continue
            if path.name.endswith("_tests.blood") or path.name.startswith("test_"):
                excluded[package] += 1
                continue
            filename = path.relative_to(root).as_posix()
            files[filename] = package
            source = blood_code(path.read_text())
            declarations = list(DECLARATION.finditer(source))
            for index, decl in enumerate(declarations):
                visibility, kind, name, receiver, _ = decl.groups()
                end = declarations[index + 1].start() if index + 1 < len(declarations) else len(source)
                if receiver:
                    implementations[package, receiver].append(source[decl.start():end])
                if name:
                    symbols[package, name] = (filename, kind, visibility, source[decl.end():end])
    visible = {
        package: {package} | {namespaces[name] for name in deps if name in namespaces}
        for package, deps in dependencies.items()
    }
    return namespaces, visible, entries, files, symbols, implementations, excluded


def graph_edges(namespaces, symbols, implementations):
    methods = defaultdict(list)
    for key in symbols:
        if "." in key[1]:
            methods[key[1].rsplit(".", 1)[1]].append(key)

    local_kinds = defaultdict(dict)
    for (package, name), (_, kind, _, _) in symbols.items():
        local_kinds[package][name] = kind
    edges, receiver_calls = {}, {}
    for key, (_, _, _, body) in symbols.items():
        package, name = key
        direct, calls = set(), set()
        if "." in name:
            direct.add((package, name.split(".", 1)[0]))
        if key in implementations:
            body += "\n" + "\n".join(implementations[key])
        local = local_kinds[package]
        for ref in REFERENCE.finditer(body):
            spelling = ref[0]
            if "." not in spelling:
                kind = local.get(spelling)
                if kind and (kind != "fn" or METHOD_CALL.match(body, ref.end())):
                    direct.add((package, spelling))
                continue
            target_package = package
            if spelling.startswith("marrow."):
                namespace, dot, spelling = spelling[7:].partition(".")
                target_package = namespaces.get("marrow." + namespace)
                if not dot or target_package is None:
                    continue

            head, dot, tail = spelling.partition(".")
            head_key = target_package, head
            if head_key in symbols:
                kind = symbols[head_key][1]
                if dot or kind != "fn" or METHOD_CALL.match(body, ref.end()):
                    direct.add(head_key)
            if not dot:
                continue
            target_key = target_package, spelling
            if target_key in symbols:
                direct.add(target_key)
                continue
            suffix = tail.rsplit(".", 1)[-1]
            if suffix in methods and (not head or head[0].islower()) and METHOD_CALL.match(body, ref.end()):
                calls.add(suffix)
        edges[key] = direct
        receiver_calls[key] = calls
    return edges, receiver_calls, methods


def walk_main(root, edges, receiver_calls, methods, visible):
    seen, waiting = set(), defaultdict(set)
    queue = [root]
    for key in queue:
        if key in seen or key not in edges:
            continue
        seen.add(key)
        queue.extend(edges[key] - seen)
        queue.extend(waiting.pop(key, ()))
        for suffix in receiver_calls[key]:
            for method in methods[suffix]:
                if method in seen or method[0] not in visible[key[0]]:
                    continue
                owner = method[0], method[1].split(".", 1)[0]
                if owner in seen:
                    queue.append(method)
                else:
                    waiting[owner].add(method)
    return seen


def tally(universe, reached):
    count = len(universe & reached)
    return {"reached": count, "unreachable": len(universe) - count, "total": len(universe)}


def reachability(root):
    namespaces, visible, entries, files, symbols, implementations, excluded = index_blood(root)
    edges, calls, methods = graph_edges(namespaces, symbols, implementations)
    roots = {name: (name, entries.get(name, "main")) for name in BINARIES}
    missing = [name for name, key in roots.items() if key not in symbols or symbols[key][1] != "fn"]
    paths = {name: walk_main(key, edges, calls, methods, visible) for name, key in roots.items()}
    reached = set().union(*paths.values())
    public = {key for key, (_, kind, visibility, _) in symbols.items() if visibility == "pub" and kind in PUBLIC}
    by_file = defaultdict(set)
    for key in public:
        by_file[symbols[key][0]].add(key)

    live_files_by_binary = {name: {symbols[key][0] for key in path} for name, path in paths.items()}
    live_files = set().union(*live_files_by_binary.values())

    def counts(scope_files, scope_public, path, path_files):
        return {"files": tally(scope_files, path_files), "public_symbols": tally(scope_public, path)}

    all_files = set(files)
    packages = {}
    for package in visible:
        scope_files = {file for file, owner in files.items() if owner == package}
        scope_public = {key for file in scope_files for key in by_file[file]}
        unwired = sorted(scope_files - live_files, key=lambda file: (-len(by_file[file]), file))
        packages[package] = {
            **counts(scope_files, scope_public, reached, live_files),
            "excluded_test_files": excluded[package],
            "public_by_kind": {
                kind: tally({key for key in scope_public if symbols[key][1] == kind}, reached) for kind in PUBLIC
            },
            "by_binary": {
                binary: counts(scope_files, scope_public, path, live_files_by_binary[binary])
                for binary, path in paths.items()
            },
            "top_unreachable_modules": [
                {"file": file, "public_symbols": len(by_file[file])} for file in unwired[:TOP_MODULES]
            ],
        }
    return {
        **counts(all_files, public, reached, live_files),
        "excluded_test_files": sum(excluded.values()),
        "public_by_kind": {kind: tally({key for key in public if symbols[key][1] == kind}, reached) for kind in PUBLIC},
        "missing_entrypoints": missing,
        "by_binary": {
            binary: counts(all_files, public, path, live_files_by_binary[binary])
            for binary, path in paths.items()
        },
        "packages": packages,
    }


REGISTRARS = {"run", "runScenario", "scenario", "test", "it"}
SUITE_REGISTRARS = {
    "e2e-marrow-cli": {"scenario", "runScenario"},  # run starts a process; test is a fixture callback.
    "e2e-mito-cli": {"scenario"},
    "e2e-mito-extensions": {"scenario"},
    **dict.fromkeys(("e2e-mito-tui-pty", "e2e-ribod", "e2e-ribo-chord"), {"run"}),
    **dict.fromkeys((
        "e2e-mito", "e2e-mito-ai", "e2e-mito-mcp-codemode", "e2e-mito-sessions", "e2e-mito-tools", "e2e-mito-tui",
    ), {"runScenario"}),
}
# These wrappers forward their first argument, with a prefix in the PTY batches.
WRAPPERS = {
    "e2e-mito-cli": {"cliScenario": ""},
    "e2e-mito-extensions": {"isolated": ""},
    "e2e-mito-tui": {"live": ""},
    "e2e-mito-tui-pty": {
        "live": "", "direct": "", "liveEditor": "",
        "batch6": "batch6.", "batch7": "batch7.", "batch7Resume": "batch7.resume.",
        "batch8": "batch8.", "batch9": "batch9.", "batch10": "batch10.",
        "batch11": "batch11.", "batch12": "batch12.",
    },
}
INCLUDES = {"e2e-mito-tui-pty": ("e2e-mito-tui",)}
UPSTREAM_ID = re.compile(r"(?<![\w#])#(\d+)\b", re.ASCII)
TS_TOKEN = re.compile(
    r'//[^\n]*|/\*.*?\*/|"(?:[^"\\\n]|\\.)*"|\'(?:[^\'\\\n]|\\.)*\''
    r"|[A-Za-z_$][\w$]*|\d[\w.]*|===|!==|==|!=|=>|\?\?|&&|\|\||\.\.\.|[^\s]",
    re.S | re.ASCII,
)
TS_REGEX = re.compile(r"/(?:\[[^\]\\\n]*(?:\\.[^\]\\\n]*)*\]|\\.|[^/[\\\n])+/[a-z]*")
TS_IDENTIFIER = re.compile(r"[A-Za-z_$][\w$]*", re.ASCII)
TEMPLATE_PART = re.compile(r"\\.|\$\{|\x60", re.S)
UNRESOLVED = object()
UNDEFINED = object()


def template_parts(source, start):
    """Split a template into text and tokenized interpolations."""
    end = start + 1
    parts = []
    while marker := TEMPLATE_PART.search(source, end):
        if marker[0].startswith("\\"):
            parts.append(source[end:marker.end()])
            end = marker.end()
            continue
        parts.append(source[end:marker.start()])
        end = marker.end()
        if marker[0] == "`":
            return parts, end
        expression = []
        depth = 0
        for token, end in ts_tokens(source, end):
            if token == "}" and not depth:
                break
            depth += (token == "{") - (token == "}")
            expression.append(token)
        else:
            break
        parts.append(expression)
    raise ValueError("unterminated TypeScript template")


def ts_tokens(source, start=0):
    # A regex literal can start in expression position. Its delimiters are
    # invisible to the structural scan, as are strings and fixture templates.
    regex_after = {None, "(", "[", "{", "=", "=>", ",", ":", ";", "return", "?", "!", "&&", "||", "??"}
    previous = None
    matches = TS_TOKEN.finditer(source, start)
    while match := next(matches, None):
        token, end = match[0], match.end()
        if token[0] == "/" and token.startswith(("//", "/*")):
            continue
        if token == "`":
            _, end = template_parts(source, match.start())
            token = source[match.start():end]
            matches = TS_TOKEN.finditer(source, end)
        if token == "/" and previous in regex_after:
            regex = TS_REGEX.match(source, match.start())
            if regex:
                token, end = regex[0], regex.end()
                matches = TS_TOKEN.finditer(source, end)
        yield token, end
        previous = token


def delimiters(tokens):
    pairs = {}
    stack = []
    opening = {"(": ")", "[": "]", "{": "}"}
    for index, token in enumerate(tokens):
        if token in opening:
            stack.append((index, opening[token]))
        elif token in (")", "]", "}"):
            if not stack or stack[-1][1] != token:
                raise ValueError(f"unbalanced TypeScript delimiter near token {index}")
            pairs[stack.pop()[0]] = index
    if stack:
        raise ValueError("unterminated TypeScript delimiter")
    return pairs


def split_at(tokens, pairs, start, end, separators):
    """Yield spans divided only by separators outside bracketed expressions."""
    cursor = start
    while cursor < end:
        if tokens[cursor] in separators:
            yield start, cursor
            start = cursor + 1
        cursor = pairs.get(cursor, cursor) + 1
    if start < end:
        yield start, end


def string_value(token):
    return re.sub(r"\\(['\"\x60\\$])", r"\1", token[1:-1])


def title_value(value):
    if value is UNDEFINED:
        return "undefined"
    if value is None:
        return "null"
    if isinstance(value, bool):
        return str(value).lower()
    if isinstance(value, (str, int)):
        return str(value)
    return "<?>"


def unresolved(value):
    return value is UNRESOLVED or isinstance(value, str) and "<?>" in value


def ts_value(tokens, pairs, start, end, bindings):
    if start < end and tokens[start] in {"[", "{"}:
        closing = pairs.get(start, end)
        if closing + 1 < end and tokens[closing + 1] == "satisfies":
            end = closing + 1
    if end - start >= 2 and tokens[end - 2:end] == ["as", "const"]:
        end -= 2
    if start >= end:
        return UNRESOLVED
    first = tokens[start]
    if end == start + 1:
        if first.startswith(('"', "'")):
            return string_value(first)
        if first.startswith("`"):
            parts, _ = template_parts(first, 0)
            return "".join(
                part if isinstance(part, str) else
                title_value(ts_value(part, delimiters(part), 0, len(part), bindings))
                for part in parts
            )
        if first.isdecimal():
            return int(first)
        literals = {"true": True, "false": False, "null": None, "undefined": UNDEFINED}
        return bindings.get(first, literals.get(first, UNRESOLVED))

    if pairs.get(start) == end - 1:
        if first == "(":
            return ts_value(tokens, pairs, start + 1, end - 1, bindings)
        spans = split_at(tokens, pairs, start + 1, end - 1, {","})
        if first == "[":
            items = []
            for a, b in spans:
                if a < b and tokens[a] == "...":
                    spread = ts_value(tokens, pairs, a + 1, b, bindings)
                    if not isinstance(spread, list):
                        return UNRESOLVED
                    items.extend(spread)
                else:
                    items.append(ts_value(tokens, pairs, a, b, bindings))
            return items
        properties = {}
        for a, b in spans:
            key = tokens[a]
            if a + 1 < b and tokens[a + 1] == ":":
                if key.startswith(('"', "'")):
                    key = string_value(key)
                properties[key] = ts_value(tokens, pairs, a + 2, b, bindings)
            elif a + 1 == b and TS_IDENTIFIER.fullmatch(key):
                properties[key] = bindings.get(key, UNRESOLVED)
            else:
                return UNRESOLVED
        return properties

    for operator in ("?", "??", "===", "!==", "==", "!=", "+"):
        spans = list(split_at(tokens, pairs, start, end, {operator}))
        if len(spans) < 2:
            continue
        left = ts_value(tokens, pairs, *spans[0], bindings)
        if operator == "?":
            branches = list(split_at(tokens, pairs, spans[1][0], end, {":"}))
            if len(branches) == 2 and not unresolved(left):
                return ts_value(tokens, pairs, *branches[0 if left is not UNDEFINED and left else 1], bindings)
            return UNRESOLVED
        if operator == "+":
            return "".join(title_value(ts_value(tokens, pairs, a, b, bindings)) for a, b in spans)
        right = ts_value(tokens, pairs, spans[1][0], end, bindings)
        if operator == "??":
            return right if left is None or left is UNDEFINED else left
        if unresolved(left) or unresolved(right):
            return UNRESOLVED
        return (left == right) == (operator in {"===", "=="})

    if first == "!" and end == start + 2:
        value = ts_value(tokens, pairs, start + 1, end, bindings)
        return UNRESOLVED if unresolved(value) else value is UNDEFINED or not value
    if end - start >= 3 and tokens[end - 2] == ".":
        value = ts_value(tokens, pairs, start, end - 2, bindings)
        if isinstance(value, dict):
            return value.get(tokens[end - 1], UNDEFINED)
    if tokens[end - 1] in {"]", ")"}:
        opening = pairs.get(start, start) + 1
        while opening < end:
            if pairs.get(opening) == end - 1:
                return ts_postfix(tokens, pairs, start, opening, end - 1, bindings)
            opening = pairs.get(opening, opening) + 1
    return UNRESOLVED


def ts_postfix(tokens, pairs, start, opening, close, bindings):
    if tokens[opening] == "[":
        value = ts_value(tokens, pairs, start, opening, bindings)
        key = ts_value(tokens, pairs, opening + 1, close, bindings)
        if isinstance(value, (list, tuple, str)) and not unresolved(value) and type(key) is int:
            return value[key] if 0 <= key < len(value) else UNDEFINED
        return UNRESOLVED

    if opening < start + 3 or tokens[opening - 2] != ".":
        return UNRESOLVED
    method = tokens[opening - 1]
    if method not in {"entries", "join", "map"}:
        return UNRESOLVED
    items = ts_value(tokens, pairs, start, opening - 2, bindings)
    if not isinstance(items, list):
        return UNRESOLVED
    argument = opening + 1
    if method == "entries" and argument == close:
        return list(enumerate(items))
    if method == "join":
        separator = "," if argument == close else ts_value(tokens, pairs, argument, close, bindings)
        if isinstance(separator, str) and not unresolved(separator) and all(isinstance(item, str) for item in items):
            return separator.join(items)
    if method == "map" and argument < close:
        if tokens[argument] == "(" and pairs[argument] == argument + 2:
            name, arrow = tokens[argument + 1], argument + 3
        else:
            name, arrow = tokens[argument], argument + 1
        if arrow + 1 < close and tokens[arrow] == "=>" and TS_IDENTIFIER.fullmatch(name):
            return [ts_value(tokens, pairs, arrow + 1, close, bindings | {name: item}) for item in items]
    return UNRESOLVED


def bind_iteration(tokens, pairs, start, end, value):
    if start + 1 == end:
        return {tokens[start]: value}
    fields = split_at(tokens, pairs, start + 1, end - 1, {","})
    if tokens[start] == "[" and isinstance(value, (tuple, list)):
        return {tokens[a]: item for (a, b), item in zip(fields, value) if a + 1 == b}
    if tokens[start] == "{" and isinstance(value, dict):
        bindings = {}
        for a, b in fields:
            if a + 1 == b:
                bindings[tokens[a]] = value.get(tokens[a], UNDEFINED)
            elif a + 3 == b and tokens[a + 1] == ":":
                bindings[tokens[a + 2]] = value.get(tokens[a], UNDEFINED)
        return bindings
    return {}


def registrations(source, suite):
    lexed = list(ts_tokens(source))
    tokens = [token for token, _ in lexed]
    pairs = delimiters(tokens)
    wrappers = WRAPPERS.get(suite, {})
    names = SUITE_REGISTRARS.get(suite, REGISTRARS) | wrappers.keys()
    candidates = [
        i for i, token in enumerate(tokens[:-1])
        if token in names and tokens[i + 1] == "("
        and (i == 0 or tokens[i - 1] in {"await", "{", "}", ";", ")", "=>", "="})
    ]
    titles, warnings = [], []

    def warn(index, message):
        line = source.count("\n", 0, lexed[index][1]) + 1
        warnings.append(f"line {line}: {message}")

    def scan(start, end, bindings):
        index = start
        while index < end:
            token = tokens[index]
            if token in {"const", "let"} and index + 2 < end:
                name = tokens[index + 1]
                equal = index + 2
                if tokens[equal] == ":":
                    equal += 1
                    while equal < end and tokens[equal] not in {"=", ";", "=>", "}", "const", "let"}:
                        equal = pairs.get(equal, equal) + 1
                if equal < end and tokens[equal] == "=":
                    first = equal + 1
                    if name in names:
                        # Registrar/forwarding arrow declarations are not registrations.
                        params = first + (tokens[first] == "async")
                        if tokens[params] == "(":
                            arrow = pairs[params] + 1
                            while arrow < end and tokens[arrow] not in {"=>", ";", "}"}:
                                arrow += 1
                            if arrow < end and tokens[arrow] == "=>":
                                body = arrow + 1
                                index = (pairs[body] if tokens[body] == "{" else pairs.get(body + 1, body)) + 1
                                continue
                    if tokens[first] not in {"await", "async"}:
                        # Consume postfix calls and indexes, including opaque ones,
                        # so a runtime expression cannot look like a literal binding.
                        value_end = pairs.get(first, first) + 1
                        while value_end < end:
                            if tokens[value_end] in {"(", "["}:
                                value_end = pairs[value_end] + 1
                            elif value_end + 1 < end and tokens[value_end] in {
                                ".", "?", ":", "??", "+", "-", "*", "/", "%", "&&", "||",
                                "===", "!==", "==", "!=", "as",
                            }:
                                value_end = pairs.get(value_end + 1, value_end + 1) + 1
                            else:
                                break
                        bindings[name] = ts_value(tokens, pairs, first, value_end, bindings)
                    else:
                        bindings[name] = UNRESOLVED
            if token == "function" and tokens[index + 1] in names and tokens[index + 2] == "(":
                body = pairs[index + 2] + 1
                while body < end and tokens[body] != "{":
                    body += 1
                if body < end:
                    index = pairs[body] + 1
                    continue
            if token == "for" and tokens[index + 1] == "(":
                close = pairs[index + 1]
                body = close + 1
                if tokens[body] == "{":
                    stop = pairs[body]
                    found = bisect_left(candidates, body)
                    if found < len(candidates) and candidates[found] < stop:
                        spans = list(split_at(tokens, pairs, index + 2, close, {"of"}))
                        if len(spans) == 2:
                            rows = ts_value(tokens, pairs, *spans[1], bindings)
                            if isinstance(rows, list):
                                pattern_start, pattern_end = spans[0]
                                for row in rows:
                                    iteration = bind_iteration(tokens, pairs, pattern_start + 1, pattern_end, row)
                                    scan(body + 1, stop, bindings | iteration)
                            else:
                                warn(index, "cannot expand scenario loop; supply a manifest")
                        else:
                            warn(index, "unsupported scenario loop; supply a manifest")
                    index = stop + 1
                    continue
            if token in names and index + 1 < end and tokens[index + 1] == "(":
                candidate = bisect_left(candidates, index)
                if candidate < len(candidates) and candidates[candidate] == index:
                    stop = pairs[index + 1]
                    title = next(split_at(tokens, pairs, index + 2, stop, {","}), None)
                    if title and title[0] < title[1]:
                        value = title_value(ts_value(tokens, pairs, *title, bindings))
                        if "<?>" in value:
                            warn(index, "partially resolved scenario title; supply a manifest for exact titles")
                        titles.append(wrappers.get(token, "") + value)
                    else:
                        warn(index, "missing scenario title; supply a manifest")
                    index = stop + 1
                    continue
            index += 1

    scan(0, len(tokens), {})
    return titles, sorted(set(warnings))


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def binary_for_script(suite):
    # The Chord suite starts the daemon. marrow is the installed CLI name.
    suffix = suite.removeprefix("e2e-")
    if suffix == "ribo-chord":
        return "ribod"
    for prefix, binary in [
        ("marrow-cli", "marrow_cli"), ("marrow_cli", "marrow_cli"), ("marrow", "marrow_cli"),
        ("ribod", "ribod"), ("ribo", "ribo"), ("mito", "mito"),
    ]:
        if suffix == prefix or suffix.startswith(prefix + "-"):
            return binary
    return "unassigned"


def upstream_ids(titles):
    return sorted({int(match) for title in titles for match in UPSTREAM_ID.findall(title)})


def exercised(root, manifest_dir=None):
    scripts, locations = {}, defaultdict(list)
    for path in sorted((root / "scripts").glob("e2e-*.ts")):
        source = path.read_bytes()
        digest = hashlib.sha256(source).hexdigest()
        manifest_warnings = []
        scan_warnings = []
        titles = None
        manifest = manifest_dir / (path.stem + ".json") if manifest_dir else None
        if manifest and manifest.exists():
            try:
                data = json.loads(manifest.read_text())
                if not isinstance(data, dict) or data.get("script_sha256") != digest:
                    raise ValueError("manifest script digest does not match")
                titles = data.get("scenarios")
                if not isinstance(titles, list) or not all(isinstance(title, str) for title in titles):
                    titles = None
                    raise ValueError("manifest requires a list of scenario titles")
            except (OSError, ValueError) as error:
                manifest_warnings.append(str(error))
        inventory = "manifest" if titles is not None else "source"
        if titles is None:
            try:
                titles, scan_warnings = registrations(source.decode("utf-8"), path.stem)
            except (ValueError, IndexError, KeyError) as error:
                titles = []
                scan_warnings.append(f"cannot scan registrations: {error}; supply a manifest")
        ids = upstream_ids(titles)
        for case_id in ids:
            locations[case_id].append(path.name)
        scripts[path.stem] = {
            "binary": binary_for_script(path.stem),
            "scenarios": len(titles),
            "upstream_ids": ids,
            "script_sha256": digest,
            "inventory": inventory,
            "inventory_complete": not scan_warnings,
            "includes": list(INCLUDES.get(path.stem, ())),
            "warnings": manifest_warnings + scan_warnings,
        }
    by_binary = {}
    for binary in (*BINARIES, "unassigned"):
        suites = [suite for suite in scripts.values() if suite["binary"] == binary]
        if suites or binary != "unassigned":
            by_binary[binary] = {
                "scenarios": sum(suite["scenarios"] for suite in suites),
                "unique_upstream_ids": len({case_id for suite in suites for case_id in suite["upstream_ids"]}),
            }
    return {
        "scenarios": sum(suite["scenarios"] for suite in scripts.values()),
        "unique_upstream_ids": len(locations),
        "duplicates": [
            {"id": case_id, "scripts": locations[case_id]}
            for case_id in sorted(locations) if len(locations[case_id]) > 1
        ],
        "by_binary": by_binary,
        "scripts": scripts,
    }


def git(root, *args):
    return subprocess.check_output(["git", "-C", str(root), *args], text=True).strip()


def suite_name(name):
    stem = name.removesuffix(".ts")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", stem):
        raise ValueError("suite must be a name, such as e2e-mito-ai")
    return stem if stem.startswith("e2e-") else "e2e-" + stem


def suite_digests(root, suite):
    digests = {}
    for name in (suite, *INCLUDES.get(suite, ())):
        path = root / "scripts" / (name + ".ts")
        if not path.is_file():
            raise FileNotFoundError(f"missing suite script {path.relative_to(root)}")
        digests[name] = sha256(path)
    return digests


def valid_timestamp(value):
    if not isinstance(value, str):
        raise ValueError("artifact timestamp must be an ISO 8601 string")
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.utcoffset() is None:
        raise ValueError("artifact timestamp must include a time zone")
    return parsed


def validate_record(data):
    if not isinstance(data, dict) or data.get("schema_version") != 1:
        raise ValueError("expected a version 1 run artifact")
    for key in ("suite", "binary", "head", "binary_sha256"):
        if not isinstance(data.get(key), str) or not data[key]:
            raise ValueError(f"missing or invalid {key}")
    if not Path(data["binary"]).is_absolute():
        raise ValueError("artifact binary path must be absolute")
    if not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", data["head"]):
        raise ValueError("invalid git HEAD digest")
    if not re.fullmatch(r"[0-9a-f]{64}", data["binary_sha256"]):
        raise ValueError("invalid binary SHA-256 digest")
    for key in ("passed", "failed", "skipped", "exit_code"):
        if type(data.get(key)) is not int or (key != "exit_code" and data[key] < 0):
            raise ValueError(f"invalid {key}")
    if "source_dirty" in data and type(data["source_dirty"]) is not bool:
        raise ValueError("source_dirty must be a boolean")
    script_digests = data.get("script_sha256")
    if not isinstance(script_digests, dict) or not script_digests:
        raise ValueError("script_sha256 must be a nonempty map of suite names to digests")
    return valid_timestamp(data.get("timestamp"))


def record_run(root, directory, suite, binary, passed, failed, skipped, exit_code):
    suite = suite_name(suite)
    script_digests = suite_digests(root, suite)
    # Preserve the path used for the run so retargeting a symlink invalidates it.
    path = binary.absolute()
    data = {
        "schema_version": 1,
        "suite": suite,
        "head": git(root, "rev-parse", "HEAD"),
        "source_dirty": bool(git(root, "status", "--porcelain", "--", "pkg")),
        "binary": str(path),
        "binary_sha256": sha256(path),
        "script_sha256": script_digests,
        "exit_code": exit_code,
        "passed": passed,
        "failed": failed,
        "skipped": skipped,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
    validate_record(data)
    directory.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=directory, prefix=".run-", delete=False) as out:
        temporary = Path(out.name)
        try:
            json.dump(data, out, indent=2)
            out.write("\n")
            out.close()
            target = directory / f"{suite}-{out.name.rsplit('-', 1)[-1]}.json"
            temporary.replace(target)
        finally:
            temporary.unlink(missing_ok=True)
    return target, data


def verify_runs(root, head, directories):
    records, invalid = [], []
    for path in sorted({file.absolute() for directory in directories for file in directory.glob("*.json")}):
        try:
            data = json.loads(path.read_text())
            timestamp = validate_record(data)
            suite = suite_name(data["suite"])
            records.append((timestamp, path, suite, data))
        except (OSError, ValueError) as error:
            invalid.append({"artifact": str(path), "reason": str(error)})
    active, runs, digests = set(), [], {}
    passing_runs = passed = skipped = 0
    source_dirty = bool(records and git(root, "status", "--porcelain", "--", "pkg"))
    for _, path, suite, data in sorted(records, reverse=True):
        binary = Path(data["binary"])
        reasons = []
        if data["head"] != head:
            reasons.append("git HEAD changed")
        if source_dirty or data.get("source_dirty"):
            reasons.append("production sources differ from recorded HEAD")
        if binary not in digests:
            try:
                digests[binary] = sha256(binary)
            except OSError:
                digests[binary] = None
        if digests[binary] is None:
            reasons.append("binary missing or unreadable")
        elif digests[binary] != data["binary_sha256"]:
            reasons.append("binary SHA-256 changed")
        try:
            current_scripts = suite_digests(root, suite)
        except OSError:
            current_scripts = None
        if data["script_sha256"] != current_scripts:
            reasons.append("suite script SHA-256 changed or missing")
        if reasons:
            status = "stale"
        elif suite in active:
            status = "superseded"
        elif data["exit_code"] or data["failed"]:
            status = "failed"
        elif not data["passed"]:
            status = "no_passes"
        else:
            status = "verified"
            passing_runs += 1
            passed += data["passed"]
            skipped += data["skipped"]
        active.add(suite)
        runs.append({**data, "artifact": str(path), "status": status, "reasons": reasons})

    return {
        "passing_runs": passing_runs,
        "reported_passes": passed,
        "reported_skips": skipped,
        "stale_runs": sum(run["status"] == "stale" for run in runs),
        "runs": runs,
        "invalid_artifacts": invalid,
    }


def report(root, artifacts_dir, manifest_dir=None, results_dir=None):
    graph = reachability(root)
    suites = exercised(root, manifest_dir)
    head = git(root, "rev-parse", "HEAD")
    directories = [artifacts_dir]
    if results_dir:
        directories.append(results_dir)
    return {
        "schema_version": 1,
        "head": head,
        "reachable": graph,
        "exercised": suites,
        "verified": verify_runs(root, head, directories),
    }


def fraction(counts):
    return f"{counts['reached']}/{counts['total']}"


def print_report(data):
    graph, suites, verified = data["reachable"], data["exercised"], data["verified"]
    print(f"Marrow parity  Worktree at HEAD {data['head'][:12]}")
    print("Reachable  Static production graph from the four binary entrypoints")
    print(f"{'Binary':<15} {'Files reached':>14} {'Public reached':>15} {'E2E scenarios':>14} {'Upstream IDs':>13}")
    for binary in BINARIES:
        row = graph["by_binary"][binary]
        e2e = suites["by_binary"][binary]
        print(f"{binary:<15} {fraction(row['files']):>14} {fraction(row['public_symbols']):>15} "
              f"{e2e['scenarios']:>14} {e2e['unique_upstream_ids']:>13}")
    print(f"{'Total (unique)':<15} {fraction(graph['files']):>14} {fraction(graph['public_symbols']):>15} "
          f"{suites['scenarios']:>14} {suites['unique_upstream_ids']:>13}")
    if graph["missing_entrypoints"]:
        print("Missing entrypoints  " + ", ".join(graph["missing_entrypoints"]))
    print(f"Unreachable  {graph['files']['unreachable']} files, {graph['public_symbols']['unreachable']} public symbols")
    print()
    print(f"{'Package':<22} {'Files':>9} {'Public':>11}   Largest unreachable module")
    for name, row in graph["packages"].items():
        top = row["top_unreachable_modules"]
        module = f"{Path(top[0]['file']).name} ({top[0]['public_symbols']} public)" if top else "-"
        print(f"{name:<22} {fraction(row['files']):>9} {fraction(row['public_symbols']):>11}   {module}")

    print()
    print("Exercised  Compiled-binary scenario inventory")
    print(f"{'Suite':<30} {'Scenarios':>9} {'Upstream IDs':>13}")
    for name, row in suites["scripts"].items():
        print(f"{name:<30} {row['scenarios']:>9} {len(row['upstream_ids']):>13}")
        for warning in row["warnings"]:
            print(f"  {warning}")
    complete = sum(row["inventory_complete"] for row in suites["scripts"].values())
    print(f"Inventory complete  {complete}/{len(suites['scripts'])} suites")
    print(f"Cross-script duplicate IDs  {len(suites['duplicates'])}")
    for duplicate in suites["duplicates"]:
        print(f"  #{duplicate['id']}  {', '.join(duplicate['scripts'])}")

    print()
    print(f"Verified  {verified['passing_runs']} fresh passing runs, {verified['reported_passes']} reported passes, "
          f"{verified['reported_skips']} skips, {verified['stale_runs']} stale runs")
    for run in verified["runs"]:
        reason = ", ".join(run["reasons"])
        print(f"  {run['suite']}  {run['status']}" + (f" ({reason})" if reason else ""))
    for invalid in verified["invalid_artifacts"]:
        print(f"  Invalid artifact {invalid['artifact']}  {invalid['reason']}")


def main(argv=None, root=ROOT):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--json", action="store_true", help="emit a versioned JSON report")
    parser.add_argument("--check-dupes", action="store_true",
                        help="exit 1 if scripts share upstream IDs or registration scans are incomplete")
    parser.add_argument("--artifacts-dir", type=Path, default=root / ARTIFACTS,
                        help="run artifact directory (default .cache/parity-truth)")
    parser.add_argument("--e2e-manifest-dir", type=Path, help="directory with digest-pinned scenario manifests")
    parser.add_argument("--results-dir", type=Path, help="additional directory of run artifacts")
    parser.add_argument("--record", action="store_true", help="record the outcome of a completed run")
    parser.add_argument("--suite", help="suite name, with or without e2e-")
    parser.add_argument("--binary", type=Path, help="compiled executable used for the run")
    parser.add_argument("--passed", type=int)
    parser.add_argument("--failed", type=int)
    parser.add_argument("--skipped", type=int)
    parser.add_argument("--exit-code", type=int, help="actual exit code (default 1 on failures, otherwise 0)")
    args = parser.parse_args(argv)
    try:
        if args.record:
            if args.check_dupes:
                parser.error("--record and --check-dupes are mutually exclusive")
            if any(value is None for value in (args.suite, args.binary, args.passed, args.failed, args.skipped)):
                parser.error("--record requires --suite, --binary, --passed, --failed and --skipped")
            exit_code = args.exit_code if args.exit_code is not None else int(args.failed != 0)
            path, data = record_run(root, args.artifacts_dir, args.suite, args.binary,
                                    args.passed, args.failed, args.skipped, exit_code)
            print(json.dumps({**data, "artifact": str(path)}, indent=2) if args.json else f"Recorded {path}")
            return 0
        if any(value is not None for value in (args.suite, args.binary, args.passed, args.failed, args.skipped, args.exit_code)):
            parser.error("run options require --record")
        data = report(root, args.artifacts_dir, args.e2e_manifest_dir, args.results_dir)
        if args.json:
            print(json.dumps(data, indent=2))
        else:
            print_report(data)
        if not args.check_dupes:
            return 0
        suites = data["exercised"]
        incomplete = False
        for name, suite in suites["scripts"].items():
            if not suite["inventory_complete"]:
                incomplete = True
                for warning in suite["warnings"]:
                    print(f"parity-truth: incomplete E2E scan for {name}.ts: {warning}", file=sys.stderr)
        return int(incomplete or bool(suites["duplicates"]))
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        print(f"parity-truth: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
