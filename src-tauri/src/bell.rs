//! Finds real terminal bells in PTY output.

/// BEL (0x07) also ends OSC strings such as window titles, which shells and agents
/// print on every prompt. This tracks escape sequences across reads so only a BEL
/// that would actually ring counts.
#[derive(Default)]
pub struct BellScanner {
    state: State,
}

#[derive(Default, Clone, Copy, PartialEq)]
enum State {
    #[default]
    Text,
    Escape,
    /// Inside an OSC string, which BEL ends.
    Osc,
    /// Inside a DCS, SOS, PM or APC string, where BEL is just data.
    Data,
    /// After ESC inside either, which ends the string.
    StringEnd,
}

impl BellScanner {
    /// Consume the next chunk of output. True if it rings the bell.
    pub fn rang_in(&mut self, chunk: &[u8]) -> bool {
        const BEL: u8 = 0x07;
        const CAN: u8 = 0x18;
        const SUB: u8 = 0x1a;
        const ESC: u8 = 0x1b;

        let mut rang = false;
        for &byte in chunk {
            self.state = match (self.state, byte) {
                (State::Text | State::Escape, BEL) => {
                    rang = true;
                    State::Text
                }
                (State::Text | State::Escape | State::StringEnd, ESC) => State::Escape,
                (State::Osc | State::Data, ESC) => State::StringEnd,
                (State::Escape | State::StringEnd, b']') => State::Osc,
                (State::Escape | State::StringEnd, b'P' | b'X' | b'^' | b'_') => State::Data,
                (State::Osc, BEL) | (State::Osc | State::Data, CAN | SUB) => State::Text,
                (State::Osc | State::Data, _) => self.state,
                (State::Text | State::Escape | State::StringEnd, _) => State::Text,
            };
        }
        rang
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rings(chunks: &[&[u8]]) -> bool {
        let mut scanner = BellScanner::default();
        // Every chunk has to be scanned, also after the first bell.
        chunks.iter().filter(|chunk| scanner.rang_in(chunk)).count() > 0
    }

    #[test]
    fn a_bare_bell_rings() {
        assert!(rings(&[b"done\x07"]));
        assert!(rings(&[b"\x1b[31mred\x1b[0m\x07"]));
    }

    #[test]
    fn a_bell_that_ends_a_title_or_marker_does_not_ring() {
        assert!(!rings(&[b"\x1b]0;~/project\x07$ "]));
        assert!(!rings(&[b"\x1b]133;A\x07$ \x1b]133;B\x07"]));
        assert!(!rings(&[b"\x1b]0;half a ti", b"tle\x07$ "]));
        assert!(!rings(&[b"\x1b", b"]0;title\x07"]));
        assert!(!rings(&[b"\x1bPtmux;\x1b\x1b]0;title\x07\x1b\\"]));
    }

    #[test]
    fn a_bell_after_a_finished_title_rings() {
        assert!(rings(&[b"\x1b]0;title\x07\x07"]));
        assert!(rings(&[b"\x1b]0;title\x1b\\\x07"]));
        assert!(rings(&[b"\x1b]0;title\x1b", b"\\", b"\x07"]));
    }

    #[test]
    fn a_bell_inside_a_data_string_does_not_ring_or_end_it() {
        assert!(!rings(&[b"\x1bPabc\x07def\x07\x1b\\"]));
        assert!(rings(&[b"\x1bPabc\x07\x1b\\\x07"]));
    }

    #[test]
    fn an_aborted_string_does_not_swallow_later_bells() {
        assert!(rings(&[b"\x1b]0;title\x18text\x07"]));
        assert!(rings(&[b"\x1b]0;title\x1b[31mtext\x07"]));
    }
}
