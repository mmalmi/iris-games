//! One globe per WASM instance. Positions and speeds use metres and seconds.
use rapier3d::prelude::*;

const PLAYER_RADIUS: f64 = 0.45;
const BALL_LIMIT: usize = 24;
const REBASE_DISTANCE: f64 = 64.0;
const EARTH_GRAVITY: f64 = 9.81;
const BLADES: Group = Group::GROUP_2;

// Match the renderer's right-handed Frame, independent of the planet's pole.
fn frame(axis: Vector, up: Vector) -> Rotation {
    let z = axis.normalize();
    let x = up.cross(z).normalize();
    Rotation::from_mat3(&Matrix::from_cols(x, z.cross(x), z))
}

struct Globe {
    world: PhysicsWorld,
    origin: Vector,
    ground: ColliderHandle,
    obstacles: Vec<ColliderHandle>,
    rotors: Vec<RigidBodyHandle>,
    player: RigidBodyHandle,
    head: ColliderHandle,
    touching_blades: bool,
    struck: bool,
    recovery: f64,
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
        // The helmet follows the local vertical. Keep the centre of mass at the
        // controller, and use only feet contacts to decide whether we can jump.
        let head = world.insert_collider(
            ColliderBuilder::ball(0.37)
                .translation(up * 0.82)
                .density(0.0)
                .friction(0.0)
                .friction_combine_rule(CoefficientCombineRule::Min),
            Some(player),
        );
        Self {
            world,
            origin,
            ground,
            obstacles: vec![],
            rotors: vec![],
            player,
            head,
            touching_blades: false,
            struck: false,
            recovery: 0.0,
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

    fn add_fixed(&mut self, center: Vector, shape: ColliderBuilder) {
        let handle = self
            .world
            .insert_collider(shape.translation(center - self.origin), None);
        self.obstacles.push(handle);
    }

    fn obstacle(&mut self, center: Vector, radius: f64) {
        self.add_fixed(center, ColliderBuilder::ball(radius));
    }

    fn box_obstacle(&mut self, center: Vector, axis: Vector, up: Vector, half: Vector) {
        let shape = ColliderBuilder::cuboid(half.x, half.y, half.z)
            .rotation(frame(axis, up).to_scaled_axis());
        self.add_fixed(center, shape);
    }

    fn trunk(&mut self, center: Vector, up: Vector, half_height: f64, radius: f64) {
        let rotation = Rotation::from_rotation_arc(Vector::Y, up.normalize());
        let shape =
            ColliderBuilder::cylinder(half_height, radius).rotation(rotation.to_scaled_axis());
        self.add_fixed(center, shape);
    }

    fn rotor(&mut self, center: Vector, axis: Vector, up: Vector, angle: f64, rate: f64) {
        let rotation = frame(axis, up) * Rotation::from_rotation_z(angle);

        // The spars and canvas use the same local centres and sizes as blades().
        // All four arms and the hub share a single moving body.
        let mut pieces = vec![(Pose::translation(0.0, 0.0, 0.08), SharedShape::ball(0.43))];
        for i in 0..4 {
            let turn = Rotation::from_rotation_z(i as f64 * std::f64::consts::FRAC_PI_2);
            for (offset, size) in [
                ([0.0, 2.28, 0.0], [0.19, 4.65, 0.2]),
                ([0.55, 2.95, 0.0], [0.98, 3.35, 0.105]),
            ] {
                let [x, y, z] = size;
                pieces.push((
                    Pose::from_parts(turn * Vector::from_array(offset), turn),
                    SharedShape::cuboid(x / 2.0, y / 2.0, z / 2.0),
                ));
            }
        }
        let (body, _) = self.world.insert(
            RigidBodyBuilder::kinematic_velocity_based()
                .pose(Pose::from_parts(center - self.origin, rotation))
                .angvel(axis.normalize() * rate),
            ColliderBuilder::compound(pieces)
                .collision_groups(InteractionGroups::default().with_memberships(BLADES))
                .restitution(0.68)
                .restitution_combine_rule(CoefficientCombineRule::Max),
        );
        self.rotors.push(body);
    }

    fn clear_obstacles(&mut self) {
        for handle in self.rotors.drain(..) {
            self.world.remove_body(handle);
        }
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
        // Keep the head above the feet as the local vertical changes.
        self.world.colliders[self.head].set_translation_wrt_parent(up * 0.82);
        // Give the physical impulse time to carry the avatar before steering
        // back towards the requested speed.
        self.recovery = (self.recovery - dt).max(0.0);
        let acceleration = if self.recovery > 0.0 {
            1.0
        } else if self.grounded {
            56.0
        } else {
            14.0
        };
        // Accelerate in the tangent plane without cancelling fall/jump velocity.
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
            if body.is_dynamic() && !body.is_sleeping() {
                let down = -(self.origin + body.translation()).normalize_or_zero();
                body.reset_forces(false);
                let gravity = self.gravity + if id == self.player { curvature } else { 0.0 };
                body.add_force(down * (body.mass() * gravity), false);
            }
        }
        self.world.step();

        let touching_blades = !self.rotors.is_empty()
            && [self.head, self.feet].into_iter().any(|part| {
                self.world.contact_pairs_with(part).any(|pair| {
                    let other = if pair.collider1 == part {
                        pair.collider2
                    } else {
                        pair.collider1
                    };
                    self.world.colliders[other].collision_groups().memberships == BLADES
                        && pair.has_any_active_contact()
                })
            });
        self.struck = touching_blades && !self.touching_blades && self.recovery == 0.0;
        self.touching_blades = touching_blades;
        if self.struck {
            self.recovery = 0.68;
        }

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
