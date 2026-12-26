#!/usr/bin/env python3
"""Generates syntaxes/just.tmLanguage.json. Edit this file, not the JSON, then run ./build.sh.

Regexes are Oniguruma (what VS Code's TextMate engine uses). Raw strings keep them readable.
"""
import json
import pathlib

NAME = r"[A-Za-z_][A-Za-z0-9_-]*"
# Keywords are also legal recipe names (`set x:`, `mod x \` + continuation), so the keyword rules
# only match the keyword's own syntax: what may follow a setting, module or unexport name.
STRING_START = r"""(?:[xf]{1,2})?['\"]"""
PATH = rf"{NAME}(?:::{NAME})*"  # module::recipe
# Line end that is not a backslash continuation: `foo \` carries the item onto the next line.
# VS Code's engine appends "\n" to each line and `$` also matches after it, so check both spots.
EOL = r"(?<!\\)(?<!\\\n)$"
# Zero-width "this line is indented or blank": recipe bodies continue while this holds.
BODY_WHILE = r"^(?=[ \t]|$)"

# Shebang interpreters -> (embedded scope suffix, grammar to include). Order matters: first match wins.
SHEBANGS = [
    ("python", r"python[0-9.]*|pypy[0-9.]*|uv[ \t]+run", "source.python"),
    ("typescript", r"deno|tsx|ts-node", "source.ts"),
    ("javascript", r"node(?:js)?|bun|zx", "source.js"),
    ("ruby", r"ruby", "source.ruby"),
    ("perl", r"perl", "source.perl"),
    ("lua", r"lua(?:jit)?", "source.lua"),
    ("powershell", r"pwsh|powershell", "source.powershell"),
    ("shell", r"bash|sh|zsh|dash|ksh|ash|fish", "source.shell"),
]
# `#!/usr/bin/env -S uv run`, `#!/usr/bin/python3`, `#! /bin/bash` ...
GUARD_CHAR = r"[^\s()=\"'`{}$]"  # what interpolation-guard treats as part of a word
SHEBANG_PREFIX = r"#![ \t]*(?:\S*/)?(?:env[ \t]+(?:(?:-\S*|\w+=\S*)[ \t]+)*)?(?:\S*/)?"


def inc(*names):
    return [{"include": n if n.startswith(("#", "source.")) else "#" + n} for n in names]


def group(open_, close, name):
    return {
        "begin": open_,
        "end": close,
        "beginCaptures": {"0": {"name": f"punctuation.section.{name}.begin.just"}},
        "endCaptures": {"0": {"name": f"punctuation.section.{name}.end.just"}},
        "patterns": inc("expression"),
    }


def strings():
    pats = []
    for q, kind in (("'''", "single.block"), ('"""', "double.block"), ("'", "single"), ('"', "double")):
        esc = inc("escape") if q.startswith('"') else []
        # f-strings (1.44+) interpolate {{ }}; x-strings are shell-expanded; both may combine.
        for prefix, extra in ((r"xf|fx|f", inc("interpolation-or-escape")), (r"x", []), ("", [])):
            pats.append({
                "begin": rf"(?<![A-Za-z0-9_-])({prefix})({q})" if prefix else f"({q})",
                "end": q,
                "beginCaptures": (
                    {"1": {"name": "storage.type.string.just"}, "2": {"name": "punctuation.definition.string.begin.just"}}
                    if prefix else {"1": {"name": "punctuation.definition.string.begin.just"}}
                ),
                "endCaptures": {"0": {"name": "punctuation.definition.string.end.just"}},
                "name": f"string.quoted.{kind}.just" + (".format" if "f" in prefix else ""),
                "patterns": extra + esc,
            })
    for q, kind in (("```", "block"), ("`", "line")):
        pats.append({
            "begin": q, "end": q,
            "beginCaptures": {"0": {"name": "punctuation.definition.string.begin.just"}},
            "endCaptures": {"0": {"name": "punctuation.definition.string.end.just"}},
            "name": f"string.interpolated.backtick.{kind}.just",
        })
    return {"patterns": pats}


def shebang_bodies():
    rules = []
    for lang, interp, scope in SHEBANGS:
        rules.append({
            "begin": rf"^([ \t]+)({SHEBANG_PREFIX}(?:{interp})(?![A-Za-z0-9_-]).*)$",
            "while": BODY_WHILE,
            "beginCaptures": {"2": {"name": "comment.line.shebang.just"}},
            "contentName": f"meta.embedded.block.{lang}",
            "patterns": inc(scope),
        })
    # Unknown interpreter: no embedded grammar, but still a script body with {{ }} highlighted.
    rules.append({
        "begin": r"^([ \t]+)(#!.*)$",
        "while": BODY_WHILE,
        "beginCaptures": {"2": {"name": "comment.line.shebang.just"}},
        "contentName": "meta.embedded.block.other",
    })
    return {"patterns": rules}


def hash_comment(lookbehind):
    return {
        "begin": rf"(?:^|(?<={lookbehind}))(#)(?!!)",
        "end": "$",
        "beginCaptures": {"1": {"name": "punctuation.definition.comment.just"}},
        "name": "comment.line.number-sign.just",
        "patterns": inc("interpolation-or-escape"),
    }


ATTRIBUTE_INNER = [
    {
        "begin": r"\(",
        "end": r"\)",
        "patterns": [
            {"match": rf"({NAME})[ \t]*(=)(?!=)",
             "captures": {"1": {"name": "variable.parameter.keyword.just"},
                          "2": {"name": "keyword.operator.assignment.just"}}},
            *inc("expression"),
        ],
    },
    {"match": NAME, "name": "entity.other.attribute-name.just"},
    {"match": ":", "name": "punctuation.separator.key-value.just"},
    {"match": ",", "name": "punctuation.separator.comma.just"},
    *inc("string"),
]

HEADER_INNER = [
    *inc("string"),
    {
        "begin": r":(?!=)",
        "end": rf"(?={EOL})",
        "beginCaptures": {"0": {"name": "punctuation.separator.recipe.just"}},
        "patterns": [
            *inc("comment-inline"),
            {"match": "&&", "name": "keyword.operator.subsequent.just"},
            {
                "begin": rf"(\()[ \t]*({PATH})",
                "end": r"\)",
                "beginCaptures": {
                    "1": {"name": "punctuation.section.parens.begin.just"},
                    "2": {"name": "entity.name.function.dependency.just"},
                },
                "endCaptures": {"0": {"name": "punctuation.section.parens.end.just"}},
                "patterns": inc("expression"),
            },
            {"match": PATH, "name": "entity.name.function.dependency.just"},
            {"match": r"\\$", "name": "constant.character.escape.line-continuation.just"},
        ],
    },
    {"match": r"(=)[ \t]*(" + NAME + r")?",
     "captures": {"1": {"name": "keyword.operator.default.just"}, "2": {"name": "variable.other.just"}}},
    {"match": rf"([+*])?[ \t]*(\$)?({NAME})",
     "captures": {
         "1": {"name": "keyword.operator.variadic.just"},
         "2": {"name": "keyword.operator.export.just"},
         "3": {"name": "variable.parameter.just"},
     }},
    group(r"\(", r"\)", "parens"),
    {"match": r"\\$", "name": "constant.character.escape.line-continuation.just"},
]



def script_recipes():
    """`[script('python3')]` (or `[script: 'python3']`) recipes: the body is one script in that language.

    The attribute sits lines above the body, so one rule spans the whole recipe: it starts at the
    attribute's `[`, a nested rule runs through the remaining attributes up to the recipe name, then
    come the rest of the header and the body. It ends at the first unindented line after the body.
    A bare `[script]` takes its language from `set script-interpreter`, which can be anywhere in the
    file and so cannot be resolved here: it gets just's default, one shell script. An interpreter
    that is not recognised gets no embedded grammar, like an unknown shebang.
    """
    named = r"""[(:][ \t]*['\"](?:[^'\"\s]*/)?"""
    variants = []
    for lang, interp, scope in SHEBANGS:
        if lang == "python":
            interp += r"""|uv['\"][ \t]*,[ \t]*['\"]run"""  # [script('uv', 'run', '--script')]
        variants.append((lang, rf"{named}(?:{interp})(?![A-Za-z0-9_-])", inc(scope)))
    variants.append(("other", r"[(:]", []))
    variants.append(("shell", r"(?=[\],])", inc("source.shell")))
    rules = []
    for lang, after, body in variants:
        rules.append({
            "begin": rf"""^(\[)(?=(?:[^'\"\n]|'[^']*'|\"(?:[^\"\\]|\\.)*\")*?(?<![A-Za-z0-9_-])script[ \t]*{after})""",
            "end": r"^(?=\S)",
            "beginCaptures": {"1": {"name": "punctuation.definition.attribute.begin.just"}},
            "patterns": [
                {
                    "begin": r"\G",
                    "end": rf"^(@)?({NAME})",
                    "endCaptures": {
                        "1": {"name": "keyword.operator.quiet.just"},
                        "2": {"name": "entity.name.function.just"},
                    },
                    "patterns": [
                        {
                            "begin": r"\G",
                            "end": r"\]",
                            "endCaptures": {"0": {"name": "punctuation.definition.attribute.end.just"}},
                            "name": "meta.attribute.just",
                            "patterns": ATTRIBUTE_INNER,
                        },
                        *inc("attribute", "comment", "comment-inline"),
                    ],
                },
                # Rest of the header: starts right after the recipe name that ended the rule above.
                {"begin": r"(?<=[A-Za-z0-9_-])(?!$)", "end": EOL, "patterns": HEADER_INNER},
                {
                    "begin": r"^(?=[ \t]+\S)",
                    "while": BODY_WHILE,
                    "contentName": f"meta.embedded.block.{lang}",
                    "patterns": body,
                },
            ],
        })
    return {"patterns": rules}


repo = {
    "comment": {
        # Top-level comments start in column 0; indented lines belong to recipe bodies.
        "match": r"^(#).*$",
        "name": "comment.line.number-sign.just",
        "captures": {"1": {"name": "punctuation.definition.comment.just"}},
    },
    "comment-inline": {
        "match": r"(#).*$",
        "name": "comment.line.number-sign.just",
        "captures": {"1": {"name": "punctuation.definition.comment.just"}},
    },
    "attribute": {
        # `[private]`, `[group('x'), no-cd]`, `[arg(n, help="h")]`, `[doc: 'x']`, `[a] [b]` on one line.
        "begin": r"^(\[)|(?<=\])[ \t]*(\[)",
        "end": r"\]",
        "beginCaptures": {
            "1": {"name": "punctuation.definition.attribute.begin.just"},
            "2": {"name": "punctuation.definition.attribute.begin.just"},
        },
        "endCaptures": {"0": {"name": "punctuation.definition.attribute.end.just"}},
        "name": "meta.attribute.just",
        "patterns": ATTRIBUTE_INNER,
    },
    "import": {
        "begin": (
            rf"^(?:(import)(\?)?(?=[ \t]+{STRING_START})"
            rf"|(mod)(\?)?(?=[ \t]+{NAME}[ \t]*(?:$|#|{STRING_START})))"
        ),
        "end": EOL,
        "beginCaptures": {
            "1": {"name": "keyword.control.import.just"},
            "2": {"name": "keyword.operator.optional.just"},
            "3": {"name": "keyword.control.import.just"},
            "4": {"name": "keyword.operator.optional.just"},
        },
        "patterns": [*inc("comment-inline", "string"), {"match": NAME, "name": "entity.name.namespace.just"}],
    },
    "setting": {
        "begin": rf"^(set)[ \t]+({NAME})(?=[ \t]*(?::=|#|$))",
        "end": EOL,
        "beginCaptures": {
            "1": {"name": "keyword.other.set.just"},
            "2": {"name": "variable.other.constant.setting.just"},
        },
        "patterns": [
            {"match": ":=", "name": "keyword.operator.assignment.just"},
            {"match": r"\b(?:true|false)\b", "name": "constant.language.boolean.just"},
            *inc("expression"),
        ],
    },
    "alias": {
        "begin": rf"^(alias)[ \t]+({NAME})[ \t]*(:=)",
        "end": EOL,
        "beginCaptures": {
            "1": {"name": "keyword.other.alias.just"},
            "2": {"name": "entity.name.function.alias.just"},
            "3": {"name": "keyword.operator.assignment.just"},
        },
        "patterns": [*inc("comment-inline"), {"match": PATH, "name": "entity.name.function.just"}],
    },
    "unexport": {
        "match": rf"^(unexport)[ \t]+({NAME})(?=[ \t]*(?:#|$))",
        "captures": {"1": {"name": "storage.modifier.unexport.just"}, "2": {"name": "variable.other.just"}},
    },
    "assignment": {
        # `x := e`, lazy `x = e`, `export x := e`. Multi-line via ( ) { } [ ] or trailing `\`.
        # `export x='a':` is a recipe named export: an exported assignment always uses `:=`.
        "begin": rf"^(?:(export)[ \t]+({NAME})[ \t]*(:=)|({NAME})[ \t]*(:?=)(?!=))",
        "end": EOL,
        "beginCaptures": {
            "1": {"name": "storage.modifier.export.just"},
            "2": {"name": "variable.other.just"},
            "3": {"name": "keyword.operator.assignment.just"},
            "4": {"name": "variable.other.just"},
            "5": {"name": "keyword.operator.assignment.just"},
        },
        "patterns": inc("expression"),
    },
    "recipe-header": {
        # A name followed (outside strings) by `:` (not `:=`), an opening `(` of a multi-line default,
        # or a trailing `\` continuation.
        "begin": (
            rf"^(@)?({NAME})"
            r"(?=(?:[^:'\"`#(\\\n]|\\(?!$)|'[^']*'|\"(?:[^\"\\]|\\.)*\"|`[^`]*`)*(?::(?!=)|\(|\\$))"
        ),
        "end": EOL,
        "beginCaptures": {
            "1": {"name": "keyword.operator.quiet.just"},
            "2": {"name": "entity.name.function.just"},
        },
        "patterns": HEADER_INNER,
    },
    "script-recipe": script_recipes(),
    "body-shebang": shebang_bodies(),
    "body-linewise": {
        "begin": r"^(?=[ \t]+\S)",
        "while": BODY_WHILE,
        "patterns": inc("recipe-line"),
    },
    "recipe-line": {
        # One command line; `\` at the end continues it. Leading `@` (echo toggle) and `-` (ignore errors).
        "begin": r"^([ \t]+)([@-]*)",
        "end": EOL,
        "beginCaptures": {"2": {"name": "keyword.operator.line-prefix.just"}},
        "contentName": "meta.embedded.block.shell",
        "patterns": inc("source.shell"),
    },
    "expression": {
        "patterns": [
            *inc("comment-inline", "string"),
            {"match": r"\b(?:if|else)\b", "name": "keyword.control.conditional.just"},
            {"match": r"==|!=|=~|!~|&&|\|\||\+|/|!", "name": "keyword.operator.just"},
            {"match": rf"\b({NAME})(?=[ \t]*\()", "captures": {"1": {"name": "support.function.just"}}},
            {"match": rf"\b{NAME}", "name": "variable.other.just"},
            {"match": ",", "name": "punctuation.separator.comma.just"},
            {"match": r"\\$", "name": "constant.character.escape.line-continuation.just"},
            group(r"\(", r"\)", "parens"),
            group(r"\{", r"\}", "braces"),
            group(r"\[", r"\]", "brackets"),
        ],
    },
    "interpolation-guard": {
        # Embedded grammars have rules that start at the whitespace or word *before* `{{` and run
        # through it (e.g. bash reads `{{f()}}` as a function definition). The earliest match wins,
        # so claim that same text first; then `{{` is seen at the start of the next match.
        #
        # Written so a failed attempt is cheap: forms of any length may only start at the beginning
        # of a run of blanks or word characters (lookbehinds), and starts in the middle of a run are
        # bounded. The plain `[ \t]*WORD+(?=\{\{)` rescans to the end of the run from every position
        # in it: over a second for one 20,000-character token.
        "match": (
            rf"(?:[ \t]{{0,16}}{GUARD_CHAR}{{1,32}}|[ \t]{{1,16}}"
            rf"|(?:(?<![ \t])[ \t]++)?(?<!{GUARD_CHAR}){GUARD_CHAR}++|(?<![ \t])[ \t]++)(?=\{{\{{)"
        ),
    },
    "interpolation-or-escape": {
        "patterns": [
            {"match": r"\{\{\{\{", "name": "constant.character.escape.interpolation.just"},
            {
                "begin": r"\{\{",
                "end": r"\}\}",
                "beginCaptures": {"0": {"name": "punctuation.section.interpolation.begin.just"}},
                "endCaptures": {"0": {"name": "punctuation.section.interpolation.end.just"}},
                "name": "meta.interpolation.just",
                "patterns": inc("expression"),
            },
        ]
    },
    "string": strings(),
    "escape": {
        "patterns": [
            {"match": r'\\[nrt"\\]|\\u\{[0-9A-Fa-f]{1,6}\}|\\$', "name": "constant.character.escape.just"},
            {"match": r"\\.", "name": "invalid.illegal.escape.just"},
        ]
    },
    "heredoc": {
        # Recipe bodies are indented, so the terminator is too; the shell grammar expects column 0.
        "begin": r"(?<!<)(<<-?)(?!<)[ \t]*([\"']?)([A-Za-z_][A-Za-z0-9_]*)\2",
        "end": r"^[ \t]*(\3)(?=[ \t]*$)",
        "beginCaptures": {
            "1": {"name": "keyword.operator.heredoc.just"},
            "3": {"name": "punctuation.definition.string.heredoc.delimiter.just"},
        },
        "endCaptures": {"1": {"name": "punctuation.definition.string.heredoc.delimiter.just"}},
        "name": "string.unquoted.heredoc.just",
        "patterns": inc("interpolation-or-escape"),
    },
    "hash-comment": hash_comment(r"[ \t;&|(]"),
    "slash-comment": {
        "begin": r"(?:^|(?<=[ \t;{}()]))(//)",
        "end": "$",
        "beginCaptures": {"1": {"name": "punctuation.definition.comment.just"}},
        "name": "comment.line.double-slash.just",
        "patterns": inc("interpolation-or-escape"),
    },
}

NOT = "-string -comment -meta.interpolation.just"
grammar = {
    "$schema": "https://raw.githubusercontent.com/martinring/tmlanguage/master/tmlanguage.json",
    "name": "Just",
    "scopeName": "source.just",
    "patterns": inc(
        "comment", "script-recipe", "attribute", "import", "setting", "alias", "unexport", "assignment",
        "recipe-header", "body-shebang", "body-linewise", "comment-inline",
    ),
    # Injections reach inside the embedded languages' own rules (strings, comments, heredocs),
    # because just substitutes {{ }} before the shell or interpreter ever sees the text.
    "injections": {
        "L:meta.embedded.block -meta.interpolation.just": {"patterns": inc("interpolation-or-escape", "interpolation-guard")},
        f"L:meta.embedded.block.shell {NOT}": {"patterns": inc("heredoc", "hash-comment")},
        **{f"L:meta.embedded.block.{l} {NOT}": {"patterns": inc("hash-comment")}
           for l in ("python", "ruby", "perl", "powershell")},
        **{f"L:meta.embedded.block.{l} {NOT}": {"patterns": inc("slash-comment")}
           for l in ("javascript", "typescript")},
    },
    "repository": repo,
}

out = pathlib.Path(__file__).with_name("syntaxes") / "just.tmLanguage.json"
out.write_text(json.dumps(grammar, indent=2) + "\n")
print(f"wrote {out}")
