//! One globe per WASM instance. Positions and speeds use metres and seconds.
use rapier3d::prelude::*;

const PLAYER_RADIUS: f64 = 0.45;
const BALL_LIMIT: usize = 24;
const REBASE_DISTANCE: f64 = 64.0;
const EARTH_GRAVITY: f64 = 9.81;

struct Globe {
    world: PhysicsWorld,
    origin: Vector,
    ground: ColliderHandle,
    obstacles: Vec<ColliderHandle>,
    player: RigidBodyHandle,
    feet: ColliderHandle,
    grounded: bool,
    gravity: f64,
    balls: Vec<RigidBodyHandle>,
    next: usize,
}

impl Globe {
    fn new(radius: f64, spawn: Vector, gravity: f64) -> Self {
        let mut world = PhysicsWorld {
            gravity: Vector::ZERO,
            ..PhysicsWorld::default()
        };
        let up = spawn.try_normalize().unwrap_or(Vector::Y);
        let origin = up * radius;
        // The spherical ground reaches all the way to the planet centre, so
        // even in local coordinates its contact solver needs double precision.
        let ground =
            world.insert_collider(ColliderBuilder::ball(radius).translation(-origin), None);
        let (player, feet) = world.insert(
            RigidBodyBuilder::dynamic()
                .translation(up * PLAYER_RADIUS)
                .lock_rotations()
                .can_sleep(false),
            ColliderBuilder::ball(PLAYER_RADIUS)
                .mass(60.0)
                .friction(0.0)
                .friction_combine_rule(CoefficientCombineRule::Min),
        );
        Self {
            world,
            origin,
            ground,
            obstacles: vec![],
            player,
            feet,
            grounded: true,
            gravity: gravity.clamp(2.0, 22.0),
            balls: Vec::with_capacity(BALL_LIMIT),
            next: 0,
        }
    }

    fn position(&self, handle: RigidBodyHandle) -> Vector {
        self.origin + self.world.bodies[handle].translation()
    }

    fn obstacle(&mut self, center: Vector, radius: f64) {
        let handle = self.world.insert_collider(
            ColliderBuilder::ball(radius).translation(center - self.origin),
            None,
        );
        self.obstacles.push(handle);
    }

    fn clear_obstacles(&mut self) {
        for handle in self.obstacles.drain(..) {
            self.world.remove_collider(handle);
        }
    }

    // Only translations change. The axes stay aligned with the global frame,
    // so velocity, orientation and controller directions need no conversion.
    fn rebase(&mut self) {
        let shift = self.world.bodies[self.player].translation();
        if shift.length_squared() < REBASE_DISTANCE * REBASE_DISTANCE {
            return;
        }
        self.origin += shift;
        self.world.colliders[self.ground].set_translation(-self.origin);
        for &handle in &self.obstacles {
            let obstacle = &mut self.world.colliders[handle];
            obstacle.set_translation(obstacle.translation() - shift);
        }
        for (_, body) in self.world.bodies.iter_mut() {
            body.set_translation(body.translation() - shift, false);
        }
    }

    fn toss(&mut self, center: Vector, velocity: Vector, radius: f64) -> usize {
        let slot = self.next;
        self.next = (slot + 1) % BALL_LIMIT;
        if slot < self.balls.len() {
            self.world.remove_body(self.balls[slot]);
        }
        let (ball, _) = self.world.insert(
            RigidBodyBuilder::dynamic()
                .translation(center - self.origin)
                .linvel(velocity)
                .linear_damping(0.55)
                .angular_damping(1.0)
                .ccd_enabled(true),
            ColliderBuilder::ball(radius)
                .mass(3.0)
                .restitution(0.55)
                .restitution_combine_rule(CoefficientCombineRule::Max),
        );
        if slot == self.balls.len() {
            self.balls.push(ball);
        } else {
            self.balls[slot] = ball;
        }
        slot
    }

    fn step(&mut self, dt: f64, wish: Vector, jump: bool) {
        self.rebase();
        self.world.integration_parameters.dt = dt;
        let position = self.position(self.player);
        let actor = &mut self.world.bodies[self.player];
        let up = position.normalize();
        // Accelerate in the tangent plane without cancelling fall/jump velocity.
        let acceleration = if self.grounded { 56.0 } else { 14.0 };
        let delta = (wish - actor.linvel())
            .reject_from_normalized(up)
            .clamp_length_max(acceleration * dt);
        let mut velocity = actor.linvel() + delta;
        if self.grounded && jump {
            // Scale launch speed so low-g jumps feel light but stay playable.
            let speed = 6.5 * (self.gravity / EARTH_GRAVITY).sqrt().sqrt();
            velocity += up * (speed - velocity.dot(up));
        }
        actor.set_linvel(velocity, true);
        // Keep a runner's motion tangent to the globe, even at orbital speed.
        // Only the avatar gets this v²/r correction.
        let curvature = velocity.reject_from_normalized(up).length_squared() / position.length();

        // A single gravity vector would pull players off the far side.
        for (id, body) in self.world.bodies.iter_mut() {
            if !body.is_sleeping() {
                let down = -(self.origin + body.translation()).normalize_or_zero();
                body.reset_forces(false);
                let gravity = self.gravity + if id == self.player { curvature } else { 0.0 };
                body.add_force(down * (body.mass() * gravity), false);
            }
        }
        self.world.step();

        let actor = &self.world.bodies[self.player];
        let up = self.position(self.player).normalize();
        // Accept floors and the tops of obstacles, but never a wall beside us.
        self.grounded = actor.linvel().dot(up) < 1.0
            && self.world.contact_pairs_with(self.feet).any(|pair| {
                let sign = if pair.collider1 == self.feet {
                    -1.0
                } else {
                    1.0
                };
                pair.has_any_active_contact()
                    && pair
                        .manifolds()
                        .iter()
                        .any(|contact| sign * contact.data.normal.dot(up) > 0.55)
            });
    }
}

#[cfg(test)]
mod tests;
mod wasm;
