//! Bypass, shared by all filters: [`crate::create`] wraps every filter in a
//! [`Bypass`], which handles the [`PARAM`] parameter and crossfades between
//! the filter's output and its input.
//!
//! The input is delayed by the filter's latency, so toggling neither shifts
//! the audio nor changes the reported latency. A bypassed filter keeps
//! processing, so its envelopes are up to date when it is switched back on
//! (a leveler would otherwise need seconds to find its gain again).

use alloc::boxed::Box;
use alloc::vec;
use alloc::vec::Vec;

use crate::util::Smoother;
use crate::{Filter, FilterDesc, GraphKind, ParamInfo};

/// Must be the last entry of every filter's parameter list.
pub const PARAM: ParamInfo = ParamInfo::toggle("bypass", "Bypass", false);

/// Frames processed at once while the input is needed next to the output.
const CHUNK: usize = 128;

/// Delay line over interleaved samples.
struct Delay {
    ring: Vec<f32>,
    pos: usize,
}

impl Delay {
    /// Clear and set the length in samples.
    fn restart(&mut self, len: usize) {
        self.ring.clear();
        self.ring.resize(len, 0.0);
        self.pos = 0;
    }

    #[inline]
    fn tick(&mut self, x: f32) -> f32 {
        if self.ring.is_empty() {
            return x;
        }
        let y = core::mem::replace(&mut self.ring[self.pos], x);
        self.pos += 1;
        if self.pos == self.ring.len() {
            self.pos = 0;
        }
        y
    }

    /// Feed a block whose delayed version is not needed.
    fn feed(&mut self, buf: &[f32]) {
        // Anything older than the delay would be overwritten again.
        for &x in &buf[buf.len().saturating_sub(self.ring.len())..] {
            self.tick(x);
        }
    }
}

pub(crate) struct Bypass {
    desc: &'static FilterDesc,
    filter: Box<dyn Filter>,
    channels: usize,
    /// 0 = filter output, 1 = input.
    mix: Smoother,
    delay: Delay,
    /// Copy of the input of one chunk.
    input: Vec<f32>,
}

impl Bypass {
    pub fn new(desc: &'static FilterDesc, sample_rate: f32, channels: usize) -> Self {
        Self {
            desc,
            filter: (desc.new)(sample_rate, channels),
            channels,
            mix: Smoother::new(0.0, sample_rate as f64),
            delay: Delay { ring: Vec::new(), pos: 0 },
            input: vec![0.0; CHUNK * channels],
        }
    }

    fn bypassed(&self) -> bool {
        self.mix.target() != 0.0
    }
}

impl Filter for Bypass {
    fn set_param(&mut self, index: usize, value: f32) {
        if index + 1 == self.desc.params.len() {
            self.mix.set(PARAM.sanitize(value) as f64);
            return;
        }
        self.filter.set_param(index, value);
        // A new latency means the filter restarted its own delay line.
        let len = self.filter.latency() * self.channels;
        if len != self.delay.ring.len() {
            self.delay.restart(len);
        }
    }

    fn process(&mut self, buf: &mut [f32]) {
        if self.mix.is_settled() && !self.bypassed() {
            self.delay.feed(buf);
            self.filter.process(buf);
            return;
        }
        for chunk in buf.chunks_mut(CHUNK * self.channels) {
            let input = &mut self.input[..chunk.len()];
            input.copy_from_slice(chunk);
            self.filter.process(chunk);
            for (out, dry) in chunk.chunks_exact_mut(self.channels).zip(input.chunks_exact(self.channels)) {
                let mix = self.mix.next();
                for (s, &x) in out.iter_mut().zip(dry) {
                    let dry = self.delay.tick(x);
                    if mix == 1.0 {
                        *s = dry;
                    } else if mix != 0.0 {
                        let wet = *s as f64;
                        *s = (wet + (dry as f64 - wet) * mix) as f32;
                    }
                }
            }
        }
    }

    fn reset(&mut self) {
        self.filter.reset();
        self.delay.restart(self.filter.latency() * self.channels);
        self.mix.snap();
    }

    fn latency(&self) -> usize {
        self.filter.latency()
    }

    /// Gain meters read 0 dB while bypassed. Other meters (correlation) keep
    /// measuring the filter's output.
    fn meter(&self) -> f32 {
        match self.desc.meter {
            Some((_, "dB")) if self.bypassed() => 0.0,
            _ => self.filter.meter(),
        }
    }

    fn graph(&self, x: f32) -> f32 {
        if !self.bypassed() {
            return self.filter.graph(x);
        }
        match self.desc.graph {
            GraphKind::Transfer => x,
            GraphKind::None | GraphKind::Frequency => 0.0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{create, create_with, FILTERS};

    fn noise(samples: usize) -> Vec<f32> {
        let mut seed = 7u32;
        (0..samples)
            .map(|_| {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                (seed >> 8) as f32 / (1 << 24) as f32 * 1.8 - 0.9
            })
            .collect()
    }

    fn bypass_index(desc: &FilterDesc) -> usize {
        desc.params.len() - 1
    }

    #[test]
    fn is_last_param_of_every_filter() {
        for desc in FILTERS {
            let names: Vec<_> = desc.params.iter().map(|p| p.name).collect();
            assert_eq!(names.iter().position(|n| *n == PARAM.name), Some(bypass_index(desc)), "{}", desc.name);
        }
    }

    /// Created bypassed, the output is the delayed input from the first
    /// frame on, and meter and graph are neutral.
    #[test]
    fn outputs_delayed_input() {
        let input = noise(2 * 48000);
        for desc in FILTERS {
            let mut values: Vec<f32> = desc.params.iter().map(|p| p.min + (p.max - p.min) * 0.3).collect();
            values[bypass_index(desc)] = 1.0;
            let mut f = create_with(desc, 48000.0, 2, &values);
            let mut buf = input.clone();
            for chunk in buf.chunks_mut(2 * 1001) {
                f.process(chunk);
            }
            let delay = f.latency() * 2;
            assert!(buf[..delay].iter().all(|&s| s == 0.0), "{}", desc.name);
            assert!(buf[delay..] == input[..input.len() - delay], "{}", desc.name);
            if matches!(desc.meter, Some((_, "dB"))) {
                assert_eq!(f.meter(), 0.0, "{}", desc.name);
            }
            let neutral = if desc.graph == GraphKind::Transfer { -20.0 } else { 0.0 };
            assert_eq!(f.graph(-20.0), neutral, "{}", desc.name);
        }
    }

    /// Toggling gives the same output for any block size, and once switched
    /// off again the filter sounds as if it had never been bypassed.
    #[test]
    fn toggling_is_block_size_independent_and_keeps_state() {
        let second = 2 * 48000;
        let input = noise(3 * second);
        for desc in FILTERS {
            let run = |block: usize, bypass: bool| {
                let mut f = create(desc, 48000.0, 2);
                let mut buf = input.clone();
                for (i, part) in buf.chunks_mut(second).enumerate() {
                    f.set_param(bypass_index(desc), (bypass && i == 1) as u8 as f32);
                    for chunk in part.chunks_mut(block * 2) {
                        f.process(chunk);
                    }
                }
                buf
            };
            let toggled = run(128, true);
            assert!(toggled == run(1001, true), "{} depends on block size", desc.name);
            let never = run(128, false);
            let settled = 2 * second + second / 2;
            assert!(toggled[..second] == never[..second], "{}", desc.name);
            assert!(toggled[settled..] == never[settled..], "{} lost its state", desc.name);
        }
    }

    /// Changing the latency while bypassed keeps the input aligned with it.
    #[test]
    fn follows_latency_changes() {
        let desc = &crate::limiter::DESC;
        let lookahead = desc.params.iter().position(|p| p.name == "lookahead").unwrap();
        let mut f = create(desc, 48000.0, 1);
        f.set_param(bypass_index(desc), 1.0);
        f.reset();
        f.process(&mut noise(1000));
        f.set_param(lookahead, 10.0);
        let input = noise(2000);
        let mut buf = input.clone();
        f.process(&mut buf);
        let delay = f.latency();
        assert_eq!(delay, 479);
        assert!(buf[delay..] == input[..input.len() - delay]);
    }

    /// The crossfade must not click: on a constant input through a gain
    /// change of 24 dB the output moves in small steps only.
    #[test]
    fn crossfades() {
        let desc = &crate::stereo::DESC;
        let mut f = create_with(desc, 48000.0, 1, &[24.0]);
        let mut buf = vec![0.05f32; 48000];
        f.process(&mut buf[..1000]);
        f.set_param(bypass_index(desc), 1.0);
        f.process(&mut buf[1000..]);
        assert!(buf[0] > 0.7);
        assert_eq!(buf[47999], 0.05);
        assert!(buf.windows(2).all(|w| (w[1] - w[0]).abs() < 0.001));
    }
}
