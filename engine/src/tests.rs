use super::*;

const R: f64 = 34.0;
const DT: f64 = 1.0 / 60.0;

impl Globe {
    fn center(&self) -> Vector {
        self.position(self.player)
    }

    fn ball(&self, id: usize) -> Vector {
        self.position(self.balls[id])
    }

    fn idle(&mut self, frames: usize) {
        for _ in 0..frames {
            self.step(DT, Vector::ZERO, false);
        }
    }
}

#[test]
fn can_walk_across_the_equator_without_losing_contact() {
    let mut scene = Globe::new(R, Vector::Y, 9.81);
    for _ in 0..810 {
        let east = scene.center().normalize().cross(Vector::Z);
        scene.step(DT, east * 8.0, false);
        assert!(scene.grounded);
        assert!((scene.center().length() - R - PLAYER_RADIUS).abs() < 0.01);
    }
    assert!(scene.center().y < -33.0);
}

#[test]
fn jump_on_the_underside_has_one_takeoff_and_landing() {
    let mut scene = Globe::new(R, -Vector::Y, 9.81);
    let initial = scene.center();
    scene.step(DT, Vector::ZERO, true);
    assert!(!scene.grounded);
    scene.idle(38);
    assert!(!scene.grounded);
    assert!((initial.y - scene.center().y - 2.1).abs() < 0.1);
    scene.step(DT, Vector::ZERO, true); // A second jump in the air is ignored.
    scene.idle(65);
    assert!(scene.grounded);
    assert!(scene.center().distance(initial) < 0.01);
}

#[test]
fn a_fixed_obstacle_stops_the_player() {
    let mut scene = Globe::new(R, Vector::Y, 9.81);
    let center = scene.center() + Vector::X * 4.0;
    scene.obstacle(center, 1.0);
    for _ in 0..90 {
        scene.step(DT, Vector::X * 5.0, false);
    }
    assert!((2.5..2.6).contains(&scene.center().x));
    assert!(scene.grounded);
}

#[test]
fn tossed_ball_bounces_settles_and_can_be_pushed() {
    let mut scene = Globe::new(R, Vector::Y, 9.81);
    let slot = scene.toss(Vector::new(4.0, R + 2.0, 0.0), Vector::NEG_Y, 0.35);
    let mut hit = false;
    let mut bounced = false;
    for _ in 0..150 {
        scene.idle(1);
        let height = scene.ball(slot).length() - R;
        hit |= height < 0.37;
        bounced |= hit && height > 0.7;
    }
    assert!(bounced);
    assert!((scene.ball(slot).length() - R - 0.35).abs() < 0.01);
    let before = scene.ball(slot);
    for _ in 0..70 {
        scene.step(DT, Vector::X * 6.0, false);
    }
    assert!(scene.ball(slot).x > before.x + 1.0);
}

#[test]
fn repeated_tosses_replace_old_slots_and_drop_their_colliders() {
    let mut scene = Globe::new(R, Vector::Y, 9.81);
    for i in 0..(2 * BALL_LIMIT + 1) {
        let point = Vector::new(0.0, R + 3.0, i as f64);
        let slot = scene.toss(point, Vector::Z, 0.35);
        assert_eq!(slot, i % BALL_LIMIT);
        assert_eq!(scene.ball(slot), point);
        scene.idle(1);
    }
    assert_eq!(scene.world.bodies.len(), 1 + BALL_LIMIT);
    assert_eq!(scene.world.colliders.len(), 3 + BALL_LIMIT);
}

#[test]
fn low_gravity_travel_and_jump_do_not_launch_the_player_into_orbit() {
    for speed in [6.0, 12.0] {
        let mut scene = Globe::new(R, Vector::Y, 2.0);
        let mut peak = 0.0f64;
        for frame in 0..540 {
            let east = scene.center().normalize().cross(Vector::Z);
            scene.step(DT, east * speed, frame == 160);
            let height = scene.center().length() - R - PLAYER_RADIUS;
            peak = peak.max(height);
            if !(160..=480).contains(&frame) {
                assert!(height.abs() < 0.02, "frame {frame}: {height}");
                assert!(scene.grounded);
            }
        }
        assert!((4.3..5.1).contains(&peak), "{speed}m/s peaked at {peak}m");
    }
}

#[test]
fn kilometres_and_earth_scale_preserve_centimetres_across_rebases() {
    for radius in [500.0, 1200.0, 4000.0, 6_371_000.0] {
        let start = Vector::new(1.0, 2.0, -3.0).normalize();
        let normal = start.cross(Vector::Y).normalize();
        let mut scene = Globe::new(radius, start, 9.81);
        let mut last = scene.center();
        let mut shifts = 0;
        for _ in 0..1400 {
            let origin = scene.origin;
            let east = normal.cross(last.normalize());
            scene.step(DT, east * 6.0, false);
            if scene.origin != origin {
                shifts += 1;
            }
            let point = scene.center();
            assert!(point.distance(last) < 0.102, "teleport on radius {radius}");
            assert!(scene.grounded, "lost ground on radius {radius}");
            assert!((point.length() - radius - PLAYER_RADIUS).abs() < 0.005);
            last = point;
        }
        assert_eq!(shifts, 2);
    }
}

#[test]
fn moving_origin_and_streaming_preserve_obstacles_balls_and_player() {
    let r = 1200.0;
    let mut scene = Globe::new(r, Vector::Y, 9.81);
    let id = scene.toss(Vector::new(-2.0, r + 1.5, 0.0), Vector::NEG_Y, 0.4);
    let barrier = Vector::new(70.0, r, 0.0).normalize() * (r + PLAYER_RADIUS);
    scene.obstacle(barrier, 1.0);
    for _ in 0..740 {
        scene.step(DT, Vector::X * 6.0, false);
    }
    assert!(scene.origin.x > 63.0);
    let ball = scene.ball(id);
    assert!((ball.x + 2.0).abs() < 0.1);
    assert!((ball.length() - r - 0.4).abs() < 0.01);
    let player = scene.center();
    assert!((player.distance(barrier) - 1.0 - PLAYER_RADIUS).abs() < 0.05);
    scene.clear_obstacles();
    scene.obstacle(Vector::Z * r, 0.7);
    assert_eq!(scene.center(), player);
    assert_eq!(scene.ball(id), ball);
    for _ in 0..60 {
        scene.step(DT, Vector::X * 6.0, false);
    }
    assert!(scene.center().x > barrier.x + 2.0);
}

#[test]
fn rotor_sweeps_standing_and_jumping_players_once() {
    // At rest the lowest tip clears the feet. Only the upper collider can hit.
    for (up, axis, jump) in [
        (Vector::Y, Vector::Z, false),
        (Vector::NEG_X, Vector::Y, true),
    ] {
        let mut scene = Globe::new(1200.0, up, 9.81);
        let right = up.cross(axis);
        scene.rotor(up * 1205.84, axis, up, -0.33, 0.47);
        let mut hits = 0;
        for frame in 0..80 {
            scene.step(DT, Vector::ZERO, frame == 0 && jump);
            if scene.struck {
                hits += 1;
            }
        }
        assert_eq!(hits, 1);
        assert!(
            scene.center().dot(right) > 0.65,
            "{}",
            scene.center().dot(right)
        );
    }
}

#[test]
fn rotor_deflects_balls_and_streams_out_without_leaking() {
    let mut scene = Globe::new(1200.0, Vector::Y, 9.81);
    let center = Vector::new(3.0, 1205.84, 0.0);
    for _ in 0..8 {
        scene.rotor(center, Vector::Z, Vector::Y, 0.0, 0.47);
        scene.idle(2);
        scene.clear_obstacles();
        assert_eq!(scene.world.bodies.len(), 1);
        assert_eq!(scene.world.colliders.len(), 3);
    }
    // Shoot through the fabric, away from the spar.
    scene.rotor(center, Vector::Z, Vector::Y, 0.0, 0.47);
    let id = scene.toss(
        center + Vector::new(-0.45, -2.7, 1.0),
        Vector::NEG_Z * 8.0,
        0.27,
    );
    scene.idle(16);
    assert!(scene.ball(id).z > 0.8, "{}", scene.ball(id).z);
    assert!(!scene.struck);
}

#[test]
fn tilted_boxes_and_trunks_stop_players_until_streamed_out() {
    // At the equator global X points skyward. The box's short local Z
    // dimension faces us, so a world-axis-aligned collider would stop us early.
    let up = Vector::X;
    let forward = Vector::Y;
    for trunk in [false, true] {
        let mut scene = Globe::new(1200.0, up, 9.81);
        let at = up * 1201.75 + forward * 5.0;
        if trunk {
            scene.trunk(at, up, 1.75, 0.3);
        } else {
            scene.box_obstacle(at, forward, up, Vector::new(2.0, 1.75, 0.3));
        }
        for _ in 0..80 {
            scene.step(DT, forward * 6.0, false);
        }
        assert!((4.2..4.3).contains(&scene.center().y));
        assert!(scene.grounded);
        scene.clear_obstacles();
        for _ in 0..35 {
            scene.step(DT, forward * 6.0, false);
        }
        assert!(scene.center().y > 6.0);
    }
}

#[test]
fn rotor_motion_survives_rebase() {
    let mut scene = Globe::new(1200.0, Vector::Y, 9.81);
    let at = Vector::new(73.0, 1205.84, 5.0);
    let up = at.normalize();
    let axis = up.cross(Vector::X).normalize();
    scene.rotor(at, axis, up, 0.33, 0.47);
    scene.idle(30);
    assert!(scene.center().x.abs() < 0.001);
    for _ in 0..720 {
        scene.step(DT, Vector::X * 6.0, false);
    }
    assert!(scene.origin.x > 63.0);
    let rotor = scene.rotors[0];
    assert!(scene.position(rotor).distance(at) < 0.0001);
    let angle = 0.33 + 750.0 * DT * 0.47;
    let wanted = up * angle.cos() - up.cross(axis) * angle.sin();
    let actual = *scene.world.bodies[rotor].rotation() * Vector::Y;
    assert!(actual.distance(wanted) < 0.0001);
}

#[test]
fn low_branch_blocks_helmet_but_high_branch_allows_passage() {
    for height in [1.32, 2.3] {
        let mut scene = Globe::new(1200.0, Vector::Y, 9.81);
        scene.box_obstacle(
            Vector::new(3.0, 1200.0 + height, 0.0),
            Vector::Z,
            Vector::Y,
            Vector::new(0.15, 0.12, 2.0),
        );
        for _ in 0..55 {
            scene.step(DT, Vector::X * 6.0, false);
        }
        assert_eq!(scene.center().x > 3.5, height > 2.0);
        assert!(scene.grounded);
    }
}
