# INDI quadrotor controller

End-to-end design of the incremental nonlinear dynamic inversion (INDI)
trajectory controller. A ROS 2 node on the companion computer streams a
flat-output trajectory through the autopilot gateway (MAVLink
`FLAT_SETPOINT`); the INDI backend inside ArduPilot Copter turns it into
attitude, angular-acceleration and finally rotor commands at 400 Hz.

[Editable Excalidraw source](end-to-end.excalidraw)

![End-to-end controller data flow](end-to-end.svg)

## Components

### Companion computer (ROS 2)

| Component | Role |
| --- | --- |
| Trajectory server | rclpy node. Samples the reference trajectory (circle or figure-eight, with 3 s smooth start and stop ramps) as flat outputs `p, v, a, j, s, ψ, ψ̇, ψ̈` in NED. Shifts it to the origin latched at engagement. Publishes the setpoints to the gateway at 50 Hz under the flight runner's lease, timed by the autopilot's clock, and a straight-line contingency route home every 5 s. |
| Autopilot gateway | The only MAVLink link to the autopilot ([design](../autopilot-gateway/)). Grants one command lease at a time, checks every command against the vehicle state, forwards setpoints as `FLAT_SETPOINT` (at most 100 Hz, only while the custom controller is engaged), keeps the contingency route in the autopilot's mission and sends the failsafe heartbeat while that route is fresh. Streams the DataFlash log over MAVLink and relays ground stations on UDP 14550. |
| Flight runner | rclpy gateway client. Takes the command lease, takes off in GUIDED to 10 m and waits for a settled hover (roll/pitch rate below 1 rad/s for 2 s). Engages the custom controller (aux function 109), then writes a ready file `{case, origin, lease_id}` that starts each trajectory. |
| Ground station and raw-MAVLink tools | Attach through the gateway's UDP relay. They are never blocked and hold no lease. |

### Flight controller (ArduPilot Copter)

Each 400 Hz tick runs, in order:

1. the stock attitude and rate controller, which writes roll/pitch/yaw to the motors;
2. the custom controller, where `AC_CustomControl_INDI::update()` replaces them;
3. the motor output: the mixer, the per-motor hook and PWM.

The INDI backend (`CC_TYPE = 3`) has four stages:

1. **Outer loop: differential flatness + linear INDI** (`CC3_OUTER_EN = 1`).
   Runs while the latest setpoint is under 200 ms old; otherwise the stock
   GUIDED attitude target is used.
   `a_cmd = a_ref + K_p (p_ref − p) + K_v (v_ref − v)`, then the thrust-vector
   increment `f_cmd = LPF(f_state) + (a_cmd − g e₃) − LPF(R f_meas)`. The two
   8 Hz filters are phase-matched. The desired body z axis is
   `−f_cmd / ‖f_cmd‖`, and together with `ψ_ref` it gives `q_ref`. Body-rate and
   angular-acceleration feedforward come from the flatness map (jerk, snap and
   the yaw derivatives). Drag is never modelled: it shows up in the measured
   specific force and is cancelled by the increment. `q_ref` and `ω_ff` are
   also handed to the stock attitude controller as an override, so both
   controllers track the same target.
2. **Attitude → body-rate reference.** The attitude error is split into tilt
   and yaw rotations. Tilt is weighted fully (gain 6) and yaw less (gain 3),
   so yaw is given up first.
3. **Rate loop (INDI).** `ν = k_ω ⊙ (ω_des − ω) + ω̇_ff`. The measured angular
   acceleration is `ω̇_f = d/dt LPF₈₀(ω)` on a gyro already filtered at 20 Hz.
   The increment is `Δu = G₁⁻¹ (ν − ω̇_f)`.
4. **Output.** One of two paths:
   - **Torque space (default).** `u = LPF₈₀(u₀) + Δu` around the stock PID
     output `u₀`, sent through the stock mixer. `G₁ = diag(500, 500, 28.8)`.
   - **Rotor space** (`CC3_ROTOR_EN = 1`, needs RPM telemetry). The operating
     point is the measured per-rotor thrust `t = (Ω / Ω_max)²`, delayed by the
     same 20 Hz and 80 Hz filters as `ω̇_f`. The increment is allocated per
     rotor: `t_cmd = t_state + (T − mean t_state) + F Δu`, where the collective
     `T` comes from the stock altitude loop and `F` holds the mixer factors.
     Saturation is handled in priority order: yaw is reduced to the remaining
     headroom, then the collective is shifted, then tilt is scaled, then
     motors are clipped. A per-motor speed loop then runs on top:
     feed-forward from `Ω_des = √t_cmd · Ω_max` plus PI on the measured speed.
     The result is applied by `AP_MotorsMatrix_INDI` after the stock mix, for
     that tick only. Roll/pitch effectiveness is the analytic 343.65. Stale RPM
     falls back to the torque-space path.

Rotor speed reaches the controller through `AP_ESC_Telem`: bidirectional DShot
on hardware, the JSON backend's RPM fields in SITL. A sample counts as fresh
if it is under 20 ms old. In SITL an optional shim adds quantization, dropout
and latency.

### Vehicle physics

In simulation, a JSON physics backend runs lock-step with ArduPilot over UDP
9002. It converts PWM into a rotor speed command
(`Ω_cmd = √u · Ω_max`) and models:

- a 30 ms first-order motor lag, with an optional rotor-acceleration limit
  standing in for the ESC current limit;
- thrust and torques from `Ω²`;
- rotor-inertia yaw reaction;
- linear rotor drag;
- a 6-DOF rigid body with ground contact.

It replies with IMU data, pose, velocity and per-motor RPM. On hardware the
same firmware path reads bidirectional-DShot RPM from the ESCs.

## Measured in simulation

| Configuration | Circle / figure-eight tracking RMS | Effective rotor time constant | Command → measured ω̇ lag |
| --- | --- | --- | --- |
| Torque space | 0.025 / 0.057 m | 30 ms (open loop) | ≈ 40 ms |
| Rotor space, feed-forward only | 0.026 / 0.056 m | 32 ms | ≈ 36 ms |
| Rotor space + speed loop, 5000 rad/s² limit | 0.026 / 0.058 m | 12 ms | ≈ 26 ms |

With 0.35 N/(m/s) rotor drag switched on, every INDI variant's tracking moves
by 0.02–0.04 m, the same as run-to-run noise. The stock cascaded PID moves by
0.25–0.35 m.
