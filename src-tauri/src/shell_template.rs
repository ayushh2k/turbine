//! Fills the `{{name}}` placeholders of a preset's command template.
//!
//! A value never lands inside the template's own quotes. It is stored in a shell variable first
//! and the template only gets a quoted reference, so no shell can run what a prompt or an agent
//! wrote, however the template is quoted.

use std::collections::HashMap;

/// Linux refuses a command over 128 KB, so a longer value keeps only its end.
const MAX_VALUE: usize = 48 * 1024;

fn clamp(value: &str) -> String {
    let mut start = value.len().saturating_sub(MAX_VALUE);
    while !value.is_char_boundary(start) {
        start += 1;
    }
    value[start..].replace('\0', "")
}

/// Quotes text as one word for sh, bash, zsh and fish. Quotes and backslashes go outside the
/// quotes, because fish treats a backslash as an escape inside them.
#[cfg(not(windows))]
fn quote_word(value: &str) -> String {
    let mut word = String::from("'");
    for c in value.chars() {
        match c {
            '\'' | '\\' => word.extend(["'\\", c.encode_utf8(&mut [0; 4]), "'"]),
            _ => word.push(c),
        }
    }
    word.push('\'');
    word
}

/// Replaces every known `{{name}}` in one pass. Unknown placeholders stay as they are.
#[cfg(not(windows))]
pub fn fill(template: &str, values: &HashMap<&str, &str>) -> String {
    let mut command = String::with_capacity(template.len());
    let mut variables: Vec<(String, String)> = Vec::new();
    let mut quote: Option<char> = None;
    let mut rest = template;

    while let Some(c) = rest.chars().next() {
        if let Some((name, value, tail)) = placeholder(rest, values) {
            let variable = format!(
                "TURBINE_{}",
                name.to_ascii_uppercase()
                    .replace(|c: char| !c.is_ascii_alphanumeric(), "_")
            );
            command.push_str(&match quote {
                None => format!("\"${variable}\""),
                Some('\'') => format!("'\"${variable}\"'"),
                // Closing and reopening the quotes keeps a following letter out of the name.
                Some(_) => format!("\"\"${variable}\"\""),
            });
            if !variables.iter().any(|(known, _)| *known == variable) {
                variables.push((variable, quote_word(&clamp(value))));
            }
            rest = tail;
            continue;
        }

        command.push(c);
        rest = &rest[c.len_utf8()..];
        match (quote, c) {
            (None | Some('"'), '\\') => {
                if let Some(escaped) = rest.chars().next() {
                    command.push(escaped);
                    rest = &rest[escaped.len_utf8()..];
                }
            }
            (None, '"' | '\'') => quote = Some(c),
            (Some(open), _) if open == c => quote = None,
            _ => {}
        }
    }

    let exports: String = variables
        .iter()
        .map(|(variable, word)| format!("export {variable}={word}; "))
        .collect();
    exports + &command
}

/// cmd.exe has no quoting that keeps a double quote inside, so quotes in values become single.
#[cfg(windows)]
pub fn fill(template: &str, values: &HashMap<&str, &str>) -> String {
    let mut command = String::with_capacity(template.len());
    let mut in_quotes = false;
    let mut rest = template;
    while let Some(c) = rest.chars().next() {
        if let Some((_, value, tail)) = placeholder(rest, values) {
            let text = clamp(value).replace('"', "'").replace(['\r', '\n'], " ");
            command.push_str(&if in_quotes {
                text
            } else {
                format!("\"{text}\"")
            });
            rest = tail;
            continue;
        }
        in_quotes ^= c == '"';
        command.push(c);
        rest = &rest[c.len_utf8()..];
    }
    command
}

/// Splits a known placeholder off the start of `text`: its name, its value and what follows.
fn placeholder<'a>(
    text: &'a str,
    values: &HashMap<&str, &'a str>,
) -> Option<(&'a str, &'a str, &'a str)> {
    let (name, tail) = text.strip_prefix("{{")?.split_once("}}")?;
    values.get(name).map(|value| (name, *value, tail))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::process::Command;

    const HOSTILE: &str = "a `echo X` $(echo Y) \"q\" it's $HOME {{task}} back\\slash\nline 2!";

    fn run(shell: &str, template: &str, values: &[(&str, &str)]) -> String {
        let out = Command::new(shell)
            .args(["-c", &fill(template, &values.iter().copied().collect())])
            .output()
            .unwrap();
        assert!(out.status.success(), "{:?}", out);
        String::from_utf8(out.stdout).unwrap()
    }

    #[test]
    fn a_prompt_reaches_the_program_exactly_in_every_kind_of_quotes() {
        for shell in ["/bin/sh", "/bin/bash", "/bin/zsh", "/usr/bin/fish"] {
            if !std::path::Path::new(shell).exists() {
                continue;
            }
            for template in [
                "printf %s \"{{task.title}}\"",
                "printf %s '{{task.title}}'",
                "printf %s {{task.title}}",
            ] {
                let out = run(shell, template, &[("task.title", HOSTILE), ("task", "T")]);
                assert_eq!(out, HOSTILE, "{shell}: {template}");
            }
        }
    }

    #[test]
    fn text_around_a_placeholder_survives() {
        let out = run(
            "/bin/sh",
            "printf %s \"do \\\"{{prompt}}s\\\" now\"",
            &[("prompt", "a b")],
        );
        assert_eq!(out, "do \"a bs\" now");
    }

    #[test]
    fn nested_substitution_never_runs_a_value() {
        let out = run(
            "/bin/sh",
            "printf %s \"$(printf %s \"{{prompt}}\")\"",
            &[("prompt", "$(echo RAN)`echo RAN`")],
        );
        // The shell may split the words here, but the text itself stays inert.
        assert_eq!(out.replace(' ', ""), "$(echoRAN)`echoRAN`");
    }

    #[test]
    fn unknown_placeholders_are_left_alone() {
        let filled = fill("echo {{other}} {{", &HashMap::from([("prompt", "x")]));
        assert_eq!(filled, "echo {{other}} {{");
    }

    #[test]
    fn a_huge_value_keeps_its_end_and_still_starts() {
        let value = format!("{}é tail", "é".repeat(MAX_VALUE));
        let out = run("/bin/sh", "printf %s \"{{prompt}}\"", &[("prompt", &value)]);
        assert!(out.len() <= MAX_VALUE && out.ends_with("é tail"));
    }
}
