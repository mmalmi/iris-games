//! A driver can block for seconds compiling a pipeline at first use, including
//! on later frames as a scene fills in. Only the window thread may pump SDL.
use anyhow::Result;
use iris_games::{frame::Frame, renderer::Renderer};
use std::{
    sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender},
    thread::{self, JoinHandle},
    time::Duration,
};

struct Draw {
    renderer: Renderer,
    frame: Frame,
    size: (u32, u32),
    dpr: f32,
}

pub struct Presenter {
    // The box moves to the worker and back. One outstanding draw, no queued
    // frames, per-frame allocations, or copies of game buffers.
    draw: Option<Box<Draw>>,
    submit: SyncSender<Option<Box<Draw>>>,
    done: Receiver<(Box<Draw>, Result<()>)>,
    worker: Option<JoinHandle<()>>,
}

impl Presenter {
    pub fn new(renderer: Renderer) -> Result<Self> {
        let (submit, jobs) = mpsc::sync_channel::<Option<Box<Draw>>>(1);
        let (finished, done) = mpsc::sync_channel(1);
        let worker = thread::Builder::new()
            .name("games-render".into())
            .stack_size(8 * 1024 * 1024)
            .spawn(move || {
                while let Ok(Some(mut draw)) = jobs.recv() {
                    let (w, h) = draw.size;
                    let result = draw.renderer.render(&draw.frame, w, h, draw.dpr);
                    if finished.send((draw, result)).is_err() {
                        break;
                    }
                }
            })?;
        Ok(Self {
            draw: Some(Box::new(Draw {
                renderer,
                frame: Frame::default(),
                size: (0, 0),
                dpr: 1.,
            })),
            submit,
            done,
            worker: Some(worker),
        })
    }

    pub fn renderer(&mut self) -> &mut Renderer {
        &mut self.draw.as_mut().unwrap().renderer
    }

    pub fn present(
        &mut self,
        events: &mut sdl3::EventPump,
        frame: &mut Frame,
        width: u32,
        height: u32,
        dpr: f32,
    ) -> Result<()> {
        let mut draw = self.draw.take().unwrap();
        std::mem::swap(frame, &mut draw.frame);
        draw.size = (width, height);
        draw.dpr = dpr;
        self.submit.send(Some(draw)).expect("render thread stopped");
        loop {
            match self.done.recv_timeout(Duration::from_millis(32)) {
                Ok((mut draw, result)) => {
                    std::mem::swap(frame, &mut draw.frame);
                    self.draw = Some(draw);
                    return result;
                }
                // Service native messages, leaving input queued for the event loop.
                Err(RecvTimeoutError::Timeout) => events.pump_events(),
                Err(RecvTimeoutError::Disconnected) => panic!("render thread stopped"),
            }
        }
    }
}

impl Drop for Presenter {
    fn drop(&mut self) {
        // The surface must not outlive the SDL window, even on early return.
        let _ = self.submit.send(None);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}
