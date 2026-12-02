//! The Terminal tab's emulator is upstream vt100 0.16.2 and `Pane` strictly clamps its minimum screen size to 2x2
//! (`MIN_SIDE = 2`). These tests verify that 2x2+ screens handle arbitrary ANSI/UTF-8/resize streams cleanly and that
//! `Pane` never instantiates or resizes the emulator below 2x2.

/// A small deterministic generator (xorshift), so a failure repeats.
struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

/// Terminal output weighted towards what moves rows and cells around.
fn stream(rng: &mut Rng, len: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(len + 64);
    while out.len() < len {
        let n = rng.below(60) + 1;
        let piece: Vec<u8> = match rng.below(34) {
            0..=5 => b"y\r\n".to_vec(),
            6 => b"\r\n".to_vec(),
            7 => b"\n".to_vec(),
            8 => (0..rng.below(250)).map(|i| b'a' + (i % 26) as u8).collect(),
            9 => "日本語の文字".as_bytes().to_vec(),
            10 => "e\u{301}\u{302}x".as_bytes().to_vec(),
            11 => format!("\x1b[{n}A").into_bytes(),
            12 => format!("\x1b[{n}B").into_bytes(),
            13 => format!("\x1b[{n}C").into_bytes(),
            14 => format!("\x1b[{n}D").into_bytes(),
            15 => format!("\x1b[{};{}H", rng.below(70), rng.below(210)).into_bytes(),
            16 => format!("\x1b[{}J", rng.below(4)).into_bytes(),
            17 => format!("\x1b[{}K", rng.below(3)).into_bytes(),
            18 => format!("\x1b[{n}L").into_bytes(),
            19 => format!("\x1b[{n}M").into_bytes(),
            20 => format!("\x1b[{n}P").into_bytes(),
            21 => format!("\x1b[{n}@").into_bytes(),
            22 => format!("\x1b[{n}X").into_bytes(),
            23 => format!("\x1b[{n}S").into_bytes(),
            24 => format!("\x1b[{n}T").into_bytes(),
            25 => format!("\x1b[{};{}r", rng.below(30), rng.below(70)).into_bytes(),
            26 => b"\x1b[r".to_vec(),
            27 => format!(
                "\x1b[{};{};{}m",
                30 + rng.below(8),
                40 + rng.below(8),
                rng.below(10)
            )
            .into_bytes(),
            28 => format!("\x1b[48;2;{};{};{}m", n, n * 2, n * 3).into_bytes(),
            29 => b"\x1b[0m".to_vec(),
            30 => [b"\x1b7".as_slice(), b"\x1b8", b"\x1bM", b"\x1bD", b"\x1bE"]
                [rng.below(5) as usize]
                .to_vec(),
            31 => [
                b"\x1b[?1049h".as_slice(),
                b"\x1b[?1049l",
                b"\x1b[?6h",
                b"\x1b[?6l",
                b"\x1b[?7l",
                b"\x1b[?7h",
            ][rng.below(6) as usize]
                .to_vec(),
            32 => b"\t\x08\x07".to_vec(),
            _ => {
                if rng.below(40) == 0 {
                    b"\x1bc".to_vec()
                } else {
                    (0..rng.below(16)).map(|_| rng.below(256) as u8).collect()
                }
            }
        };
        out.extend_from_slice(&piece);
    }
    out
}

/// Screens at `MIN_SIDE = 2` (`2x2`, `2x80`, `40x2`) take arbitrary streams without panicking and keep the cursor valid.
#[test]
fn two_by_two_screens_take_any_output() {
    for (seed, rows, cols, scrollback) in [
        (11u64, 2u16, 2u16, 0usize),
        (12, 2, 2, 50),
        (13, 2, 80, 0),
        (14, 2, 80, 100),
        (15, 40, 2, 0),
        (16, 40, 2, 100),
    ] {
        let mut rng = Rng(0x9e37_79b9_7f4a_7c15 ^ seed);
        let mut parser = vt100::Parser::new(rows, cols, scrollback);
        parser.process("日本\r\n日\x1b[1;1H日y\r\nwrapping text past the edge 日本".as_bytes());
        for _ in 0..40 {
            let bytes = stream(&mut rng, 4000);
            let mut at = 0;
            while at < bytes.len() {
                let end = (at + 1 + rng.below(300) as usize).min(bytes.len());
                parser.process(&bytes[at..end]);
                at = end;
            }
            let screen = parser.screen();
            let (r, c) = screen.size();
            let (cr, cc) = screen.cursor_position();
            assert!(
                cr < r && cc <= c,
                "seed {seed}: cursor {cr},{cc} on {r}x{c}"
            );
            let _ = screen.contents_formatted();
        }
        parser.process(b"\x1b[0m\x1b[r\x1bc\x1b[1;1Hx");
        assert_eq!(
            parser.screen().cell(0, 0).unwrap().contents(),
            "x",
            "seed {seed}"
        );
    }
}

/// The pane never gives the emulator a screen under two rows or two columns, whatever the console or the window says.
#[test]
fn the_pane_keeps_its_emulator_at_least_two_by_two() {
    let mut pane = toolroll_tui::term::Pane::opening("t".into(), 1);
    pane.hello(1, 1, false);
    assert_eq!(pane.parser.screen().size(), (2, 2));
    pane.forget();
    assert_eq!(pane.parser.screen().size(), (2, 2));
    // A one-row or one-column pane on screen asks for no size (the emulator keeps the last).
    let mut pane = toolroll_tui::term::Pane::opening("t".into(), 1);
    pane.hello(100, 30, false);
    pane.drawn = true;
    for (w, h) in [(1, 30), (100, 1), (1, 1)] {
        pane.area = ratatui::layout::Rect::new(0, 0, w, h);
        assert_eq!(pane.wanted_size(), None, "{w}x{h}");
        assert_eq!(pane.parser.screen().size(), (30, 100));
    }
    pane.area = ratatui::layout::Rect::new(0, 0, 2, 2);
    assert_eq!(pane.wanted_size(), Some((2, 2)));
}
