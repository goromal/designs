# autopilot-gateway — Service Spec

Status: draft for review
Owner: Andrew Torgesen
Spec revision: 7; runtime pin: pending (msrs `ff4bea3` or later, cu29 `=1.0.0-rc2`, statig `=0.4.1`)

## Purpose and boundary

The gateway is the only process on the mission computer that talks to the
autopilot. It speaks MAVLink v2 to the autopilot and ROS 2 to every other
mission-computer service. It also relays MAVLink to a ground-control station
and records the autopilot's DataFlash log. [Context drawing](context.excalidraw):

![Autopilot gateway context](context.svg)

The gateway is thin. It owns:

- **The link:** connection health, stream-rate setup, a companion heartbeat.
- **Command authority:** one ROS 2 client at a time may command the vehicle,
  under a lease.
- **Command translation:** arming, mode, takeoff and custom-controller
  engagement become MAVLink commands. Each request gets exactly one result,
  taken from the autopilot's acknowledgement.
- **Setpoint forwarding:** flat trajectory setpoints from the lease holder are
  forwarded as the `FLAT_SETPOINT` dialect message, with rate and authority
  rules.
- **Telemetry:** vehicle state and status text are published on ROS 2.
- **Ground station:** raw, bidirectional MAVLink relay to one GCS endpoint.
- **DataFlash:** streaming the autopilot's log over MAVLink to files.
- **Link log (optional, `link_log_enabled`):** a record of every frame on
  the autopilot link, in both directions. With the autopilot's own DataFlash
  entries, which are always on, it covers everything exchanged between
  gateway and autopilot (R18).
- **Contingency route:** it converts the latest contingency route from the
  mission computer into a waypoint mission and keeps it on the autopilot,
  using two upload slots so a failed upload never damages the route in use.
- **Mission-computer heartbeat:** it is the only sender of the heartbeat the
  autopilot's GCS failsafe watches. It stops heartbeating when the mission
  computer can no longer be trusted, so the autopilot flies the contingency
  route on its own.

Out of scope:

- flight sequencing (takeoff → engage → trajectory), which stays in client
  services (plain ROS 2 nodes for now);
- trajectory generation and timing;
- missions, geofences and parameter management over ROS 2 (parameters stay
  available to the GCS through the relay);
- several vehicles, and MAVLink signing (see open decisions).

The autopilot owns attitude and position control, its failsafes, and the
200 ms flat-setpoint staleness fallback. All of these keep working if the
gateway stops.

Peers: the autopilot (ArduPilot Copter, system 1, component 1) over serial or
TCP; ROS 2 clients (one commander at a time, any number of observers); one GCS
over UDP; the local filesystem for DataFlash files. Startup needs only the
configured endpoints. The gateway starts disconnected and waits for the
autopilot's heartbeat.

## Authority and invariants

Authority, highest first:

1. The pilot's RC transmitter and the autopilot's own failsafes.
2. The GCS operator. GCS traffic is relayed unmodified and never blocked, even
   while a client holds the lease.
3. The ROS 2 client holding the command lease. Leases have priority classes
   (L5): a higher class preempts a lower one, and the reserved
   `contingency_manager` class is never preempted.

The autopilot's telemetry is authoritative for armed state, mode, position,
attitude and whether the custom controller is active. The gateway reports
observed state; it does not mirror commanded state.

A lease is identified by a `lease_id` that the gateway assigns, and a
`client_id` that the client supplies. The `client_id` also selects the
lease's priority class:

| Class | Priority | `client_id` | Rules |
|-------|----------|-------------|-------|
| L-contingency | 0 (highest) | `contingency_manager` (reserved) | Preempts any holder; never preempted |
| L-executive | 1 | `mission_executive` (reserved, future) | Preempts class 2 |
| L-client | 2 | any other id | Preempts nothing |

Reserved ids are configured, not hard-coded (`lease_classes`). Every class
still expires after `lease_timeout` without traffic, so a crashed contingency
manager cannot hold the vehicle forever.

| ID | Invariant or required outcome | Applies when | Evidence |
|----|-------------------------------|--------------|----------|
| R1 | At most one lease is valid at any time | always | A3, A4 |
| R2 | A command or setpoint reaches the autopilot only if it carries the current valid `lease_id` and the gateway is in S3 | always | A4, A6, A7 |
| R3 | Every `Command` request gets exactly one result: an immediate rejection, the autopilot's `COMMAND_ACK` result, `timeout` after `command_ack_timeout`, or `link_lost` | always | A5, A8, A9 |
| R4 | At most one command is outstanding at the autopilot at a time; a second request while one is pending is rejected `busy` and not sent | S3 | A5 |
| R5 | Forwarded setpoints never exceed `setpoint_rate_max`. A setpoint arriving faster is dropped, never queued, and counted | S3 | A6 |
| R6 | Setpoints are forwarded in arrival order and are never re-sent; the gateway adds no buffering beyond one control cycle | S3 | A6, A12 |
| R7 | Link loss revokes the lease, fails the outstanding command with `link_lost`, and stops setpoint forwarding in the cycle it is detected | S2, S3 | A8 |
| R8 | GCS-originated MAVLink reaches the autopilot unmodified in every state, including S1 (written as soon as the link exists) | always | A10 |
| R9 | DataFlash streaming is requested whenever the link is up and `log_mode` is not `off`. With `while_armed`, every arming session is in a file of its own. Received blocks are acknowledged, and written to the current file in sequence order without gaps or duplicates | S2, S3 | A11 |
| R10 | After a restart the gateway grants no lease and sends no command until a client acquires a new lease. It adopts whatever the autopilot reports | startup | A13 |
| R11 | A command is sent only if its state guard (table G) holds against fresh observed state. The gateway never sends ArduPilot's force values (`param2` 21196 or 2989) | always | A17, A18 |
| R12 | A setpoint is forwarded only while the vehicle is armed, airborne, in GUIDED, and the autopilot reports the custom controller engaged (I14) | S3 | A19 |
| R14 | The gateway is the only sender of heartbeats with the autopilot's GCS system id (`MAV_GCS_SYSID` = `gateway_sysid`). It sends one per `heartbeat_period` exactly when rule HB holds. The GCS relay drops any GCS frame that claims `gateway_sysid` | always | A21, A22 |
| R15 | Once the first route is verified, the slot the jump pointer selects always holds a complete, read-back-verified route. Any failure during an upload leaves the previous slot and the pointer unchanged | after the first verified route | A23, A24 |
| R16 | The gateway never writes the mission while the autopilot is executing it: AUTO, or AUTO_RTL (the landing sequence after a `DO_LAND_START` jump). A contingency route may be flying | always | A25 |
| R17 | A lease is preempted only by a strictly higher priority class. The `contingency_manager` lease is never preempted; it ends only by release or expiry | always | A26 |
| R18 | Every `FLAT_SETPOINT`, mission item written over MAVLink, command and `INDI_CONTROLLER_STATUS` is recorded by the autopilot in DataFlash (table LC). With `link_log_enabled`, every frame crossing the autopilot link in either direction is also in the gateway's link log with its send or receive time, and the two records join exactly. Logging never blocks the link | always; link log when enabled | A30, A31 |
| R13 | Bulk traffic (DataFlash blocks, GCS relay, messages no rule uses) never enters the decision cycle. Disk or GCS stalls never delay reading the autopilot link or forwarding setpoints | always | A12, A20 |

Physical outcomes when the mission computer fails, by design:

- **Gateway stops heartbeating (HB):** after `FS_GCS_TIMEOUT` (5 s) the
  autopilot's GCS failsafe jumps to the landing sequence (ArduCopter reports
  mode AUTO_RTL) and flies it:
  the active contingency route, ending in a landing. With no route on board
  it falls back to RTL. Heartbeating stops when the gateway dies, or when the
  vehicle is airborne and the active route is older than `route_stale`
  (10 s). Worst case, the vehicle starts the route about 15 s after the last
  good route arrived.
- **Contingency manager decides:** it takes the top-priority lease and
  commands `EXECUTE_CONTINGENCY`, which flies the same route immediately.

Physical outcomes when commanding stops:

- **Lease expiry or release:** setpoints stop. The autopilot uses its stock
  GUIDED target once the last setpoint is 200 ms old. The custom controller
  stays engaged, flying the stock target.
- **Gateway crash or stop:** the same, and the GCS relay and DataFlash
  streaming also stop. The autopilot stops streaming DataFlash after 10 s with
  no acknowledgement. Its GCS-loss failsafe, if configured, is the autopilot's
  responsibility.

## Configuration

| Name | Value | Units / range | Changed by / when |
|------|-------|---------------|-------------------|
| `cycle_rate` | 200 | Hz (`rate_target_hz`); 5 ms cycle | compiled in |
| `max_batch` | 64 | inputs drained per cycle | compiled in (RON) |
| `link_timeout` | 1500 | ms since the last autopilot `HEARTBEAT` | startup config |
| `lease_timeout` | 500 | ms since the last valid message from the lease holder | startup config |
| `command_ack_timeout` | 1500 | ms from sending a command to its `COMMAND_ACK` | startup config |
| `setpoint_rate_max` | 100 | Hz; minimum spacing 10 ms between forwarded setpoints | startup config |
| `state_stale` | 1500 | ms; `HEARTBEAT` and `EXTENDED_SYS_STATE` older than this make the state unknown for the guards | startup config |
| `log_queue` | 4096 | DataFlash blocks (≈ 800 kB) between the link reader and the file writer | compiled in |
| `heartbeat_period` | 1000 | ms between gateway `HEARTBEAT`s to the autopilot, while HB holds | compiled in |
| `route_stale` | 10000 | ms; an airborne vehicle whose active route was received longer ago than this loses the heartbeat | startup config |
| `slot_items` | 32 | mission items per slot (route points + speed item + landing) | startup config; changing it re-lays the mission |
| `route_points_max` | 30 | points per route | follows `slot_items` − 2 |
| `route_radius_max` | 2000 | m from the EKF origin, horizontal, for every route point | startup config |
| `route_alt_min` | 5 | m above the EKF origin for every point but the last | startup config |
| `contingency_speed` | 5 | m/s, written as `DO_CHANGE_SPEED` at the start of each slot | startup config |
| `mission_step_timeout` | 500 | ms for each mission-protocol exchange | startup config |
| `upload_deadline` | 3000 | ms for one whole upload (write, verify, point, verify) | startup config |
| `lease_classes` | `contingency_manager` → 0, `mission_executive` → 1, default → 2 | client id → priority | startup config |
| `route_source` | `contingency_manager_only` (default); this deployment sets `any` while the trajectory streamer publishes routes | `any`: accept routes from any `client_id`. `contingency_manager_only`: accept only the `client_id` with lease class 0 | startup config |
| `stream_rates` | `LOCAL_POSITION_NED` 50, `ATTITUDE_QUATERNION` 50, `HEARTBEAT` 1, `SYS_STATUS` 2, `GPS_RAW_INT` 5, `EXTENDED_SYS_STATE` 2, `INDI_CONTROLLER_STATUS` 5 | Hz, requested on each connect | startup config |
| `engage_aux_function` | 109 | ArduPilot aux function number for the custom controller | startup config |
| `log_mode` | `while_armed` | `while_armed` (one file per arming session), `always` (one file per connection), `off`; see rule LG | startup config |
| `log_rotate_delay` | 20000 | ms after a disarm before `while_armed` starts the next file; longer than ArduPilot's 15 s of logging after each disarm (`HAL_LOGGER_ARM_PERSIST`) | startup config |
| `log_dir` | `/var/lib/autopilot-gateway/dataflash` | path | startup config |
| `link_log_enabled` | false | write the `.tlog` link log. When false, the link-log writer thread is not started and nothing is queued for it | startup config |
| `link_log_dir` | `/var/lib/autopilot-gateway/tlog` | path; a new `.tlog` at every arming edge, so each arming session and each disarmed interval has its own file | startup config |
| `link_log_data_blocks` | false | include `REMOTE_LOG_DATA_BLOCK` frames in the link log. Off by default: they are the DataFlash file itself | startup config |
| `session_dir` | `/var/lib/autopilot-gateway/sessions` | path for I19 | startup config |
| `copper_log_keep_bytes` | 2 GiB | decision logs are one per run (`copper/<UTC start>.copper`); the oldest runs are deleted at startup beyond this | startup config |
| `link_log_queue` | 16384 | frames between the link threads and the link-log writer | compiled in |
| `timesync_period` | 1000 | ms between `TIMESYNC` requests used to align gateway and autopilot clocks | compiled in |
| `autopilot_endpoint` | `tcp:127.0.0.1:5760` (SITL), serial device and baud on hardware | — | startup config |
| `gcs_endpoint` | `udp:0.0.0.0:14550` | listen address; every address that sent a frame in the last 10 s is a peer and receives the autopilot's frames, so a ground station and test tools can attach together | startup config |
| `gateway_sysid` / component | 245 / 191 (`MAV_COMP_ID_ONBOARD_COMPUTER`) | MAVLink ids; must equal the autopilot's `MAV_GCS_SYSID` | startup config |
| Autopilot parameters the design relies on | `FS_GCS_ENABLE 6` (AUTO landing sequence, else RTL), `FS_GCS_TIMEOUT 5`, `MAV_GCS_SYSID 245`, `MAV_GCS_SYSID_HI 0`, `FS_OPTIONS` bit 1 clear (GUIDED is not exempt) | — | checked by the gateway on connect; a mismatch is published as `params_mismatch` and blocks TAKEOFF |

## Interfaces and data semantics

ROS 2 names are relative to the gateway node's namespace (`/autopilot`). Types
live in a new interface package, `autopilot_gateway_interfaces`.

| ID | Direction / peer | Meaning and fields | Delivery contract |
|----|------------------|--------------------|-------------------|
| I1 | in / autopilot (MAVLink) | Decision inputs: `HEARTBEAT` (mode, armed), `EXTENDED_SYS_STATE` (landed), `COMMAND_ACK`, `INDI_CONTROLLER_STATUS` (I14), and the state for I6: `LOCAL_POSITION_NED`, `ATTITUDE_QUATERNION`, `GPS_RAW_INT`, `SYS_STATUS`, `STATUSTEXT`. `REMOTE_LOG_DATA_BLOCK` goes to the DataFlash writer only (it is addressed to the gateway), and every other message goes to the GCS relay; neither enters the decision cycle (R13) | Ordered per link. Only messages from system 1, component 1 update vehicle state |
| I2 | out / autopilot (MAVLink) | `COMMAND_LONG`: `COMPONENT_ARM_DISARM`, `DO_SET_MODE`, `NAV_TAKEOFF`, `DO_AUX_FUNCTION` (engage), `SET_MESSAGE_INTERVAL`; `FLAT_SETPOINT` (dialect, I8); `REMOTE_LOG_BLOCK_STATUS`; gateway `HEARTBEAT` | Best effort. Commands are confirmed only by `COMMAND_ACK` (R3) and never retried automatically |
| I3 | in / ROS 2 service `~/acquire_control` | request `{client_id}`; reply `{granted, lease_id, priority, holder_client_id, reason}` | Reply in the cycle the request is drained. Granted when the link is up and either no lease exists or the requester's class outranks the holder's (L5) |
| I4 | in / ROS 2 service `~/release_control` | request `{lease_id}`; reply `{released, reason}` | Reply in the cycle drained |
| I5 | in / ROS 2 service `~/command` | request `{lease_id, kind: ARM \| DISARM \| SET_MODE \| TAKEOFF \| ENGAGE_CUSTOM \| DISENGAGE_CUSTOM \| EXECUTE_CONTINGENCY, mode, altitude_m}`; reply `{result: accepted \| rejected \| denied \| busy \| timeout \| link_lost \| invalid, mav_result, reason}` | Reply when the result is known (R3). `accepted` means the autopilot accepted the command, not that it completed physically; clients confirm completion from I6 |
| I6 | out / ROS 2 topic `~/vehicle_state` | `{link_up, armed, mode, landed, custom_controller_active, position_ned_m, velocity_ned_mps, attitude_quat, angular_velocity_frd (body rates, rad/s, from `ATTITUDE_QUATERNION`), gps_fix, battery_v, battery_pct, autopilot_time_boot_ms, received_stamp}` | Reliable, depth 1. Published in each cycle in which new state arrived |
| I7 | in / ROS 2 topic `~/flat_setpoint` | `{lease_id, p, v, a, j, s (NED, m and derivatives), yaw, yaw_rate, yaw_accel (rad and derivatives)}` | Best effort, depth 1. Forwarded per R2, R5, R6; otherwise dropped and counted by reason |
| I8 | out / autopilot `FLAT_SETPOINT` (custom dialect, id 42600) | `target_system, target_component`, `uint32 seq` (increments per forwarded setpoint, reset at gateway start), `uint64 time_usec` (gateway monotonic send time), float `p[3] v[3] a[3] j[3] s[3]`, `yaw, yaw_rate, yaw_accel` | The autopilot stamps it on receipt, logs it (`FSP`) and uses it while it is under 200 ms old |
| I9 | in / ROS 2 topic `~/keepalive` | `{lease_id}` | Best effort. Renews the lease (L3) when no setpoints are flowing |
| I10 | out / ROS 2 topic `~/status_text` | autopilot `STATUSTEXT` `{severity, text}` | Reliable, depth 50, in arrival order |
| I11 | out / ROS 2 topic `~/gateway_status` | `{state, lease_holder, pending_command, drop counts by reason, gcs_peer, gcs_tx/rx counts, log_state, log_file, log_blocks_written, log_gaps}` | Reliable, depth 1; 2 Hz and on change |
| I12 | both / GCS (UDP) | raw MAVLink frames | Relayed byte for byte in both directions, outside the decision logic (see the implementation mapping). GCS frames that command the vehicle (`COMMAND_LONG`, `COMMAND_INT`, `SET_MODE`, `RC_CHANNELS_OVERRIDE`, `MANUAL_CONTROL`, mission writes) are also reported to the decision logic as observations, for status only: at most one per kind per second, except mission writes, which are always reported |
| I14 | in / autopilot `INDI_CONTROLLER_STATUS` (custom dialect, id 42601) | `{engaged, outer_loop_active, setpoint_age_ms, last_setpoint_seq, rotor_mode, rpm_fallback}` at 5 Hz | Observed, not commanded, controller state. It gates setpoints (R12) and is published in I6 (`custom_controller_active`). `last_setpoint_seq` echoes I8 so the gateway can measure delivery end to end |
| I15 | in / ROS 2 topic `~/contingency_route` | `ContingencyRoute {client_id, path: nav_msgs/Path}`. `path.header.frame_id` = `local_ned` (EKF origin, NED, m). Points in flight order; the last point is the landing spot (its altitude is ignored) | Reliable, depth 1. Source check per `route_source`, then validation (RV), then upload. A newer route replaces a queued one; the one being uploaded finishes first |
| I16 | out / ROS 2 topic `~/contingency_status` | `{active_slot, active_route_age_ms, active_points, upload_state, last_error, heartbeat: sending \| withheld(reason), autopilot_in_contingency (AUTO or AUTO_RTL)}` | Reliable, depth 1; on change and at 2 Hz |
| I17 | both / autopilot mission protocol (waypoint type only) | out: `MISSION_COUNT`, `MISSION_WRITE_PARTIAL_LIST`, `MISSION_ITEM_INT`, `MISSION_REQUEST_INT` (read-back); in: `MISSION_REQUEST_INT`, `MISSION_ITEM_INT`, `MISSION_ACK`, `GPS_GLOBAL_ORIGIN`, `MISSION_CURRENT` | Decision inputs (they enter the cycle). Every exchange has `mission_step_timeout` |
| I13 | out / filesystem | DataFlash `.bin` files, one per streaming session, named `<UTC start>_<session>.bin` | Blocks written in sequence order (R9). A session ends on `STOP` (link loss, a `while_armed` rotation, shutdown) or the autopilot's 10 s timeout; block 0 arriving again also starts a new file |
| I18 | out / ROS 2 topics `~/pose` (`geometry_msgs/PoseStamped`) and `/tf` (`tf2_msgs/TFMessage`, `map → base_link`) | The vehicle's pose in ROS conventions (REP 103): `map` is ENU at the EKF origin, `base_link` is the FLU body. Converted from I6's NED position and FRD attitude | Published with each I6 while the link is up. Presentation only: decisions never read it |
| I19 | out / filesystem `sessions/<UTC arming>.json` | Flight-session record `{id, armed_utc, disarmed_utc, closed_by}`: opened at the arming edge, closed at the disarm edge (a link loss counts as a disarm) or at shutdown | Written atomically. Log collection uses these windows to select every service's files for one flight |

Clock domains: decision time is the gateway's monotonic cycle time (`now_ns`
in the recorded `Cycle`). `autopilot_time_boot_ms` is the autopilot's clock,
passed through for clients. `received_stamp` is ROS time at publication and is
for diagnostics only.

## Behavior

Editable source: [behavior.excalidraw](behavior.excalidraw); preview:

![Gateway states](behavior.svg)

Initial leaf: S1, with no lease, no pending command, and logging idle. Startup
effects: none.

| State ID / name | Meaning and invariant | Entry / exit effects |
|-----------------|-----------------------|----------------------|
| S1 / Disconnected | No autopilot heartbeat within `link_timeout`. No lease, no pending command, no setpoints forwarded. `acquire_control` and `command` are rejected `link_down` | Entry: publish status |
| S2 / Connected (composite) | Autopilot heartbeat is fresh. Default leaf S2a on entry. No history | Entry: request `stream_rates`; evaluate logging (LG) |
| S2a / Uncontrolled | Link up, no valid lease. Commands and setpoints are rejected or dropped `no_lease` | none |
| S3 / Controlled | Link up, one valid lease (holder `H`). Commands and setpoints from `H` are processed | Entry: record holder, reset `lease_last_ns`. Exit: clear lease; fail any pending command (`link_lost` or `lease_lost`) |

S3 is a leaf inside the S2 composite (S2 = {S2a, S3}). The drawing shows the
containment.

| ID | Source | Event | Guard | Target | Ordered effects / data updates |
|----|--------|-------|-------|--------|--------------------------------|
| T1 | S1 | autopilot `HEARTBEAT` | from 1/1 | S2a | update vehicle state; entry effects of S2 |
| T2 | S2a, S3 | cycle end | `now − last_heartbeat ≥ link_timeout` | S1 | in S3, the exit effects run first (R7); stop logging session; publish status |
| T3 | S2a | `acquire_control` | — | S3 | assign new `lease_id`; reply `granted` |
| T4 | S3 | `acquire_control` | requester's class does not outrank the holder's | S3 (internal) | reply `granted = false, holder_client_id`, reason `held` (also when the holder asks again: a client re-acquires only after release or expiry) |
| T4p | S3 | `acquire_control` | requester's class outranks the holder's (L5) | S3 (external self-transition) | exit effects for the old lease: its pending command is answered `preempted`, and a late `COMMAND_ACK` for it is discarded. The old `lease_id` is remembered, so its later requests get `preempted` rather than `denied`. Then the entry effects for the new lease; reply `granted` |
| T5 | S3 | `release_control` | `lease_id` matches | S2a | reply `released`; exit effects (pending command → `lease_lost`) |
| T6 | S3 | cycle end | `now − lease_last_ns ≥ lease_timeout` | S2a | exit effects; status reason `lease_expired` |
| T7 | S3 | `command` | `lease_id` matches, no pending command, request valid, state guard (table G) holds | S3 (internal) | send `COMMAND_LONG`; record pending `{kind, sent_ns}`; renew lease |
| T8 | S3 | `COMMAND_ACK` | matches the pending command id | S3 (internal) | reply `accepted` (`MAV_RESULT_ACCEPTED`) or `rejected` with `mav_result`; clear pending |
| T9 | S3 | cycle end | pending and `now − sent_ns ≥ command_ack_timeout` | S3 (internal) | reply `timeout`; clear pending |
| T10 | S3 | `flat_setpoint` | `lease_id` matches, G7 holds, and `now − last_forward_ns ≥ 10 ms` | S3 (internal) | send `FLAT_SETPOINT`; `last_forward_ns = now`; renew lease |
| T11 | S3 | `keepalive` | `lease_id` matches | S3 (internal) | renew lease |

Rejections and drops, checked in this order, first failure reported:

- `command` (I5) in S1 → `link_down`; in S2a → `no_lease`; in S3 with the
  wrong `lease_id` → `denied`; with a command pending → `busy`; with invalid
  fields (unknown mode name, takeoff altitude outside 0.5–100 m) → `invalid`;
  stale state → `state_unknown`; failed state guard → its table G reason.
  None of these renew the lease or send anything.
- `flat_setpoint` (I7) is dropped and counted by reason: `link_down`,
  `no_lease`, `wrong_lease`, `non_finite` (any NaN or infinite field),
  `not_flying`, `not_engaged`, `rate_limited`, in that order.
- `release_control` with the wrong `lease_id` → `released = false`, reason
  `not_holder`. In S1 or S2a → `released = false`, reason `no_lease`.
- `keepalive` with the wrong lease is ignored and counted.

Unexpected events: telemetry is processed in every state (it updates vehicle
state and is published, I6). A `COMMAND_ACK` with no pending command, or for a
different command, is counted and ignored. GCS-command observations (I12) only
update status counters.

Command translation (T7):

| Kind | MAVLink | Parameters |
|------|---------|------------|
| ARM / DISARM | `MAV_CMD_COMPONENT_ARM_DISARM` | p1 = 1 / 0 |
| SET_MODE | `MAV_CMD_DO_SET_MODE` | p1 = `MAV_MODE_FLAG_CUSTOM_MODE_ENABLED`, p2 = Copter custom mode (`GUIDED` 4, `LAND` 9, `LOITER` 5, `STABILIZE` 0, `ALT_HOLD` 2, `RTL` 6) |
| TAKEOFF | `MAV_CMD_NAV_TAKEOFF` | p7 = `altitude_m` above home |
| ENGAGE_CUSTOM / DISENGAGE_CUSTOM | `MAV_CMD_DO_AUX_FUNCTION` | p1 = `engage_aux_function`, p2 = 2 (high) / 0 (low) |
| EXECUTE_CONTINGENCY | `MAV_CMD_DO_LAND_START` | none: the autopilot jumps to the landing sequence (mode AUTO_RTL) |

State guards (table G), checked after the lease, busy and field checks.
They are checked against the vehicle state as observed before this event in
the cycle. "Fresh" means the latest `HEARTBEAT` and `EXTENDED_SYS_STATE` are
within `state_stale`; otherwise the command is rejected `state_unknown`. The
autopilot applies its own checks after these, and its rejection comes back as
`rejected` with the `MAV_RESULT` (R3).

| ID | Command | Allowed when (observed) | Rejection reason |
|----|---------|-------------------------|------------------|
| G1 | ARM | disarmed ∧ landed | `already_armed`, `not_landed` |
| G2 | DISARM | armed ∧ landed. Never forced. ArduPilot also refuses a MAVLink disarm in flight | `not_armed`, `in_flight` |
| G3 | TAKEOFF | armed ∧ landed ∧ mode GUIDED ∧ autopilot parameters match ∧ a verified route no older than `route_stale` | `not_armed`, `not_landed`, `not_guided`, `params_mismatch`, `no_contingency_route` |
| G4 | SET_MODE | AUTO is never accepted (use EXECUTE_CONTINGENCY). Target in {GUIDED, LOITER, LAND, RTL} at any time; also {ALT_HOLD, STABILIZE} only while landed, because manual-throttle modes airborne need a pilot | `mode_not_allowed`, `manual_mode_in_flight` |
| G5 | ENGAGE_CUSTOM | armed ∧ airborne ∧ mode GUIDED | `not_armed`, `not_airborne`, `not_guided` |
| G6 | DISENGAGE_CUSTOM | always (the safe direction: back to the stock controller) | — |
| G8 | EXECUTE_CONTINGENCY | armed ∧ airborne ∧ a verified active route. Any lease holder may send it | `not_armed`, `not_airborne`, `no_contingency_route` |
| G7 | setpoint (I7) | armed ∧ airborne ∧ GUIDED ∧ `engaged` from I14 within `state_stale` | dropped `not_flying` or `not_engaged` |

When several guard conditions fail, the first one in the listed order is
reported. Commands that are not in this table (force-disarm, flight
termination, parameter writes) are not available to ROS 2 clients. The pilot
and the GCS operator keep them.

Protection against out-of-sequence commands, from first check to last:

1. only the lease holder is heard;
2. one command is in flight at a time (`busy`);
3. table G against observed state;
4. the autopilot's own checks;
5. the pilot's RC and the GCS above everything.

For example, a DISARM sent in the air:

- from a non-holder → `denied`;
- from the holder → `in_flight`, and nothing is sent;
- if the gateway's landed state were wrong, ArduPilot would still refuse it.

Logging rules (orthogonal to the lease; rule LG is evaluated at each cycle end).
ArduPilot's MAVLink log backend sets three constraints. It fails the arming
check (`PreArm: Logging failed`) while no client is streaming, whoever arms:
the gateway, the RC transmitter or a GCS. It discards anything written before
`START` arrives. And with `LOG_DISARMED 0` it writes nothing while disarmed
except for 15 s after each disarm or failed arming attempt. So the stream is
held open on the ground, where it costs nothing, and files are cut at disarms:

- LG: `want_log = link_up ∧ log_mode ≠ off`.
- Rising edge of `want_log` → open a new session and send
  `REMOTE_LOG_BLOCK_STATUS{seqno = START, status = ACK}`.
- Falling edge → send `STOP` and close the session.
- Rotation (`while_armed` only): once the open session has carried an
  arming, and the vehicle has then been disarmed for `log_rotate_delay`, send
  `STOP` then `START`. ArduPilot starts a new log at block 0 with its own
  header, so each arming session is a complete file. Re-arming within the
  delay continues the same file.
- Link log: a roll at every arming edge (armed ↔ disarmed while the link is
  up).
- Block handling: acknowledge every received block and write it at its
  position in the file (`seqno × 200` bytes), so reordered and resent blocks
  land in place. Unacknowledged blocks are resent by ArduPilot every 100 ms,
  so the gateway sends no `NACK`. Duplicates are acknowledged and discarded.
  Blocks below the highest received that have not arrived are counted in
  `log_gaps`. While streaming is wanted and nothing has arrived for 3 s, the
  writer re-sends `START` (ArduPilot ignores it while already streaming).

### Contingency route, mission slots and heartbeat

Editable source: [contingency.excalidraw](contingency.excalidraw); preview:

![Contingency route and heartbeat](contingency.svg)

**Mission layout.** The gateway owns the autopilot's waypoint mission. The
item numbers are fixed, with N = `slot_items`:

| Seq | Item | Purpose |
|-----|------|---------|
| 0 | home | maintained by ArduPilot |
| 1 | `DO_LAND_START` | the landing sequence the failsafe (`FS_GCS_ENABLE 6`) and `EXECUTE_CONTINGENCY` jump to |
| 2 | `DO_JUMP`, target = first item of the active slot, repeat −1 (always) | the **pointer** |
| 3 … 3+N−1 | slot A: `DO_CHANGE_SPEED`, `NAV_WAYPOINT`s, `NAV_LAND`, padded with copies of the `NAV_LAND` | route |
| 3+N … 3+2N−1 | slot B: same shape | route |

**Route validation (RV)** checks, first failure reported:

- source: with `route_source = contingency_manager_only`, `client_id` must be
  the class-0 id, else `unauthorized_source`. The id is self-declared, the
  same trust as leases (see open decisions);
- frame `local_ned`;
- 2 ≤ points ≤ `route_points_max`;
- every coordinate finite;
- every point within `route_radius_max` of the origin;
- every point except the last at least `route_alt_min` above the origin;
- the EKF origin (`GPS_GLOBAL_ORIGIN`) is known.

A rejected route is reported in I16 and changes nothing.

**Conversion.** Each point is converted from local NED to WGS-84 latitude and
longitude at the EKF origin (local tangent plane, using the WGS-84
ellipsoid's radii at the origin latitude). Altitude is AMSL:
`alt = origin_alt − d`, as `MISSION_ITEM_INT` in `MAV_FRAME_GLOBAL` (absolute
altitude, integer latitude and longitude). Points 1…n−1 become `NAV_WAYPOINT`
with every parameter 0: ArduCopter stores only the hold time and uses its own
waypoint radius. Point n becomes `NAV_LAND` at that latitude and longitude,
with `param4 = 1`, the value ArduPilot reads back for that field. Every
written item is exactly what the autopilot will read back, so verification
can compare them.

**Upload (orthogonal region U, one upload at a time):**

| ID | State | Meaning / exit |
|----|-------|----------------|
| U0 | NoLayout | Layout unknown: never written, the link lost during an upload, or a GCS mission upload was observed. The next route is written as a full mission (`MISSION_COUNT` 3+2N): pointer → A and both slots = the route. Then the whole mission is read back → U1, active slot A |
| U1 | Ready(active A\|B) | Idle. A queued route starts an upload into the inactive slot → U2 |
| U2 | WritingSlot(X) | `MISSION_WRITE_PARTIAL_LIST` for X's items. Answer the autopilot's `MISSION_REQUEST_INT`s with the items; `MISSION_ACK ACCEPTED` → U3 |
| U3 | VerifyingSlot(X) | Read back X item by item with `MISSION_REQUEST_INT`. Sequence number, command and latitude and longitude must match exactly, altitude and parameters within 0.02 + 0.1 %. The frame is not compared: ArduPilot reports frame 0 for non-navigation items → U4 |
| U4 | WritingPointer(X) | Partial write of item 2 only (`DO_JUMP` → X). `MISSION_ACK ACCEPTED` → U5 |
| U5 | VerifyingPointer(X) | Read back item 2. A match makes X active, with its route's receipt time → U1 |

Any error, mismatch, `MISSION_ACK` other than ACCEPTED,
`mission_step_timeout`, or `upload_deadline` in U2–U3 → U1 with the previous
active slot. Nothing was pointed at the half-written slot, so nothing in use
changed (R15). The same failure in U4–U5 leaves the pointer state unknown,
so the gateway goes to U0. If both slots were verified before, it first
retries a single pointer write to its last verified target. Uploads pause
while the autopilot is executing the mission (AUTO or AUTO_RTL, R16) and
while the link is down, and a queued route waits. A link loss with no upload
in progress changes nothing: the autopilot keeps its mission. A link loss
during an upload sends the next upload to U0, but the active route is kept:
the half-written slot was never the jump target, and a pointer write only
ever selects a verified slot, so whichever slot the pointer selects holds a
verified route. A GCS mission upload clears the active route. A route arriving during an upload replaces the queued
one; it does not abort the upload.

**Heartbeat rule (HB)**, evaluated at each cycle end. The gateway sends a
`HEARTBEAT` (system `gateway_sysid`, type `MAV_TYPE_ONBOARD_CONTROLLER`) when
`heartbeat_period` has elapsed and:

`HB = link_up ∧ ¬(airborne_or_unknown ∧ (no verified active route ∨ now − active_route_received ≥ route_stale))`

`airborne_or_unknown` is true when the observed landed state is not
on-ground, or when it is stale while armed. HB resumes as soon as it holds
again: an upload succeeds, or the vehicle lands. A failsafe the autopilot
already started is not undone by a resumed heartbeat; a lease holder or the
operator must command a new mode.

### Logging coverage (LC)

Two records cover the link. The autopilot's DataFlash entries below are
always on. The gateway's link log is optional (`link_log_enabled`, off for
now). When enabled it is a standard `.tlog`
(pymavlink and MAVExplorer read it) holding every frame in both directions:

- commands, setpoints and mission traffic from the gateway;
- relayed GCS frames;
- heartbeats, `TIMESYNC`, telemetry and acknowledgements from the autopilot.

It leaves out only DataFlash data blocks, unless `link_log_data_blocks` is
set. The autopilot's DataFlash records what it received and decided, on its
own clock:

| Traffic | Gateway link log | Autopilot DataFlash | Join key |
|---------|------------------|---------------------|----------|
| `FLAT_SETPOINT` | every frame sent | `FSP` (new): receipt time, `seq`, `time_usec`, all 18 values, source system | `seq` |
| `COMMAND_LONG` (arm, mode, takeoff, aux, land start, message intervals) | every frame sent, and its `COMMAND_ACK` | `MAVC` (existing): source, parameters, result | command id and time |
| Mission writes (`MISSION_COUNT`, `MISSION_WRITE_PARTIAL_LIST`, `MISSION_ITEM_INT`, `MISSION_ACK`) | every frame, both directions | `MISW` (new): each item stored, with index, command, parameters, coordinates and result | mission index and time |
| Gateway `HEARTBEAT` | every frame sent | `MAV.mgs` (existing): when the failsafe heartbeat was last seen; failsafe events in `ERR` | time |
| `INDI_CONTROLLER_STATUS` | every frame received | `ICS` (new): the values as sent | time and `last_setpoint_seq` |
| Telemetry, `STATUSTEXT`, `GPS_GLOBAL_ORIGIN` | every frame received | the source data (`ATT`, `POS`, `XKF1`, `MSG`, `ORGN`, …) | time |
| Relayed GCS frames | every frame, both directions, marked by source | `MAVC` and `MISW` when they command or write the mission | time |
| `TIMESYNC` | every request and reply | — | gives the gateway↔autopilot clock offset for joining by time |

With the link log off, the DataFlash column still covers every setpoint,
command, mission write, heartbeat and status message. What is lost is the
gateway-side send time of each frame and the raw relayed GCS traffic.

The gateway sends `TIMESYNC` every `timesync_period`. ArduPilot answers it,
so the offset between the gateway's clock and the autopilot's boot clock is
in the link log throughout the flight.

**Firmware changes**, all in the ArduPilot fork:

- `FSP`: logged in the new `FLAT_SETPOINT` handler;
- `ICS`: logged where `INDI_CONTROLLER_STATUS` is sent;
- `MISW`: one line in the waypoint mission-item receive path, after an item
  is stored.

Stock ArduPilot logs mission items only when they execute or when a mission
starts, so `MISW` is the one change outside our own code.

## Ordering and time

**What is serial, and what is not.** Only decision inputs pass through the
200 Hz cycle, and they are processed serially in arrival order. That is
deliberate: it is what makes decisions reproducible and replayable. The load
is small:

- about 110 telemetry messages/s at the configured `stream_rates`, plus 50
  setpoints/s, occasional requests, and about 70 mission-protocol messages
  per route upload (every 5 s);
- under one event per 5 ms cycle on average, against `max_batch` = 64;
- the serial path adds at most one cycle (≤ 5 ms) to any decision, including
  setpoint forwarding.

Everything high-volume runs on the MAVLink transport's own threads and never
waits for the cycle (R13):

| Thread | Work | Never blocks on |
|--------|------|-----------------|
| Link reader | Reads and parses the autopilot link. Routes decision inputs to the cycle, DataFlash blocks to the log queue, and every frame to the GCS relay queue | Disk, GCS socket, the cycle. Its queues are bounded and drop instead of blocking (below) |
| Link writer | The only writer to the autopilot link. Takes frames from the cycle first and GCS frames second, so setpoints are not delayed behind a GCS parameter download | — |
| GCS relay | UDP socket to the GCS: forwards autopilot frames out and hands GCS frames to the link writer | — |
| Link-log writer (only with `link_log_enabled`) | Appends every frame the link reader receives and the link writer sends to the `.tlog`, with gateway monotonic and UTC times | A full `link_log_queue` drops frames and counts them (`link_log_dropped`). The link threads never wait on it |
| DataFlash writer | Acknowledges blocks and writes each at its position in the file | A full `log_queue` drops the newest block without acknowledging it, so ArduPilot resends it later. This shows up as a gap only if it never arrives |

The cycle decides only when logging starts and stops (rule LG). It receives
the writer's statistics as an event once per second.

One cycle (`cycle_rate` = 200 Hz) is one `Cycle { now_ns, events }`. Its
events are every input drained from the merged inbound queue, up to
`max_batch`, in arrival order. Inputs are autopilot messages (I1), ROS 2
requests and topics (I3–I5, I7, I9) and GCS observations (I12). The step:

1. Reject the cycle if `now_ns` decreased (counted; the cycle is ignored).
2. Process events in arrival order. A command or setpoint is checked against
   the state left by the events before it in the same batch. A `COMMAND_ACK`
   earlier in the batch can free the command slot for a later request.
3. Time rules at `now_ns`, in this order: link timeout (T2), then lease
   timeout (T6), then command-acknowledgement timeout (T9), then upload
   timeouts (U), then the logging rule (LG), then the heartbeat rule (HB). An input in the same cycle counts as arriving before the
   deadline check, so a heartbeat drained in the cycle that would expire the
   link keeps it up. Deadlines are inclusive (`≥`).
4. Outputs: MAVLink frames in decision order; ROS 2 replies, then
   `vehicle_state` if changed, then `gateway_status` if changed or due.

| Requirement | Bound / clock / measurement points | On violation |
|-------------|------------------------------------|--------------|
| Setpoint forwarding latency | ROS 2 receipt to MAVLink write ≤ 10 ms at p99, ≤ 15 ms max, at 50 Hz input (A12) | Reported in `gateway_status`; a release blocker |
| Cycle period | 5 ms nominal; a gap > 20 ms is counted | Counted and published |
| Inbound queue | bounded at 1024. Overflow drops the oldest telemetry first, never a command request; counted | Counted and published |
| Step work | ≤ `max_batch` events per cycle; the rest wait for the next cycle in order | — |

## Failure, recovery and lifecycle

| Condition | Detection / owner | Required state and outputs | Recovery / reset authority |
|-----------|-------------------|----------------------------|----------------------------|
| Autopilot link loss | no heartbeat for `link_timeout` (T2) | S1. Lease revoked, pending command → `link_lost`, setpoints dropped, logging session closed | Automatic on the next heartbeat (T1). Clients must acquire a new lease |
| Autopilot transport error (serial unplugged, TCP closed) | transport, reported as a recorded `LinkError` event | Same as link loss, immediately | Transport reconnects every 1 s |
| Lease holder stops | no message from the holder for `lease_timeout` (T6) | S2a. Setpoints stop; the autopilot falls back after 200 ms | A client acquires a new lease |
| Command not acknowledged | T9 | reply `timeout`; nothing resent | The client decides whether to retry |
| GCS peer silent or absent | transport | Relay continues for the last peer; status shows the peer age | Next GCS packet sets the peer |
| DataFlash gap | block rules | Gap recorded in `log_gaps`; session continues | — |
| Disk full or write error | writer | Session aborted (`STOP` sent); `log_state = error` | Next arming starts a new session if writes succeed |
| ROS 2 middleware failure | transport, recorded `RosError` | Continue MAVLink relay and logging. With no clients, the lease expires (T6) | Transport restarts the node |
| Mission computer unhealthy (route stale while airborne) | HB | Heartbeat withheld; after `FS_GCS_TIMEOUT` the autopilot flies the active route | Automatic: heartbeat resumes once a route uploads, but the autopilot stays in its failsafe mode until commanded |
| Route upload fails | U | The previous route stays active; error in I16 | Next route |
| GCS uploads a mission | observed (I12) | U0, with `gcs_mission_overwrite` reported. The next route re-lays the whole mission, overwriting the GCS's (see open decisions) | Automatic |
| Gateway crash or panic | systemd | Process exits. The autopilot keeps flying on its own control and failsafes; GCS relay and logging stop | systemd restarts after 1 s; cold start in S1 (R10) |
| SIGTERM / SIGINT | cu29 signal handler | Send `STOP` if logging, flush files, stop tasks, exit 0 | — |

The gateway cannot detect a vehicle the autopilot reports wrongly, a GCS
command conflicting with a client's intent (it reports these, I12), or a
client that keeps its lease alive while misbehaving. The pilot and GCS
operator own those cases.

## Implementation mapping and capability gaps

- **Crate:** `autopilot-gateway` (binary plus library) in its own repository,
  `goromal/autopilot-gateway`, built on msrs. MAVLink types come from the
  `mavlink` crate, with the dialect XML from `goromal/mavlink` compiled by
  `mavlink-bindgen`.
- **Dialect:** `FLAT_SETPOINT` (id 42600) and `INDI_CONTROLLER_STATUS` (id
  42601) are defined in a fork, `goromal/mavlink`. The ArduPilot fork's
  `modules/mavlink` submodule points at it, and the gateway builds from the
  same XML revision.
- **Store:** `GatewayStore` holds vehicle state, the lease `{lease_id,
  client_id, lease_last_ns}`, the pending command, setpoint timing, logging
  edge state and counters. Pure queries: `check_command`, `check_setpoint`,
  `want_log`, `translate`.
- **Machine:** statig, states S1 / S2{S2a, S3} as above. `Supervise` and
  `Advance` are dispatched in the step-3 order as separate internal events.
- **Tasks:**
  - `CycleIngressTask<Inbound>` (`max_batch` 64), fed by the transport's one
    inbound queue;
  - `FsmBatchTask<GatewayMachine>`;
  - `BatchEgressTask<Outbound>`; the transport's driver thread routes each
    effect: MAVLink frames to the link writer in decision order, log
    control to the DataFlash writer, link-log rolls to the link-log writer,
    replies and publications to the ROS 2 node.
- **Transport:** one msrs `Transport` in the gateway crate, so every input
  reaches the cycle through one queue in arrival order and the stock
  `CycleIngressTask` suffices.
  - MAVLink side: the autopilot link and GCS socket, with the threads under
    Ordering and time. Only decision inputs and GCS-command observations
    reach the DAG as recorded events. The GCS relay and the DataFlash blocks
    stay on transport threads, which keeps about 50–100 kB/s of log data out
    of the copperlists. The inbound queue holds 4096 events; beyond that the
    link threads drop and count.
  - ROS 2 side (r2r): the node, services and topics, spun every 1 ms. It
    keeps pending service requests by request id and answers them when the
    gateway emits the reply. A middleware failure restarts the node.
- **Capability gaps against the pinned msrs:** no shipped MAVLink or r2r
  transport (both live in the gateway crate); no state restoration (cold
  start is the specified behavior anyway).
- **What stays outside the deterministic seam:**
  - the GCS byte relay;
  - DataFlash acknowledgement and file writing;
  - ROS 2 publication timing.

  Their effects on decisions enter only as recorded events.

## Deployment and operations

- **Process:** systemd unit `autopilot-gateway`, `Restart=always`,
  `RestartSec=1`. Working directory `/var/lib/autopilot-gateway`, which holds
  cu29 crash reports and copper logs. Logs go to
  `/var/lib/autopilot-gateway/copper/` with 64 MiB slabs, keeping the last 2
  GiB.
- **Scheduling:** 200 Hz, paced by the daemon's main loop (an overrun
  starts the next cycle at once rather than bursting). The MAVLink transport thread runs
  `RtConfig::Fifo(40)` on hardware and normal priority in SITL.
- **Log budget:** to be measured at bring-up (template requirement). Estimate:
  about 300 B per copperlist × 200 Hz ≈ 60 kB/s ≈ 216 MB/h.
- **Replaces** `ardurouter` and `microxrce-agent` in `drone-base.nix`. In
  SITL the autopilot endpoint is TCP 5760. On hardware it is the
  flight-controller serial port. The ArduPilot parameters change:
  `DDS_ENABLE 0`, and `LOG_BACKEND_TYPE` gains the MAVLink bit (value 2).

## Observability and replay

`gateway_status` (I11) is the authoritative gateway status. Every cycle's
`Cycle` payload, including `now_ns`, is recorded, as are all outputs, so the
replay gate can rebuild every decision. That covers lease grants, command
results, forwarding and drops, timeouts and log start/stop. The gate:

- requires a clean log end and contiguous copperlist IDs;
- compares outputs as bincode bytes and reports the first divergence;
- includes a negative control: perturb the lease-holder id in one recorded
  setpoint, and the step's forwarded `FLAT_SETPOINT` must disappear.

Timing evidence comes from the log: cycle gaps from `now_ns`, step time from
the FSM slot's process time, and setpoint latency from transport receipt
stamps carried in the event payloads.

## Acceptance scenarios

| ID / requirements | Given | When (ordered inputs and times) | Then (state, required/forbidden effects, deadline) | Evidence level |
|-------------------|-------|---------------------------------|--------------------------------------------------|----------------|
| A1 / T1, T2 | S1 | heartbeat at t=0; none after | S2a at t=0; stream-rate commands sent once. S1 at t = 1500 ms exactly (not at 1495 ms) | unit |
| A2 / T1 | S2a | heartbeat at 1495 ms in the cycle with now = 1500 ms | stays S2a (input before deadline) | unit |
| A3 / R1, T3, T4 | S2a | acquire(A), then acquire(B) in the same batch | A granted; B `held` with holder A | unit |
| A4 / R2, T7 | S3 holder A | command from B; setpoint from B | `denied`; setpoint dropped `wrong_lease`; nothing sent | unit |
| A5 / R3, R4, T8, T9 | S3 | ARM, then TAKEOFF before ack; ack ACCEPTED at 200 ms; a third command never acked | ARM → `accepted`; TAKEOFF → `busy`; third → `timeout` at sent + 1500 ms exactly | unit |
| A6 / R5, R6, T10 | S3 | setpoints every 5 ms for 1 s | exactly one forwarded per 10 ms window, in order; the rest counted `rate_limited`; none re-sent | unit |
| A7 / R2 | S2a | setpoint, command without a lease | dropped `no_lease`; command `no_lease`; no MAVLink output | unit |
| A8 / R7 | S3 with ARM pending | heartbeats stop | at `link_timeout`: S1; ARM reply `link_lost`; lease revoked; setpoints dropped `link_down` | unit + SITL |
| A9 / T5, T6 | S3 | release from holder; or silence for 500 ms | S2a with reply; or S2a at exactly 500 ms with `lease_expired` | unit |
| A10 / R8 | any state, a GCS attached | GCS sends `COMMAND_LONG` and parameter reads | bytes reach the autopilot unmodified; replies reach the GCS; status counts the GCS command | transport + SITL |
| A11 / R9 | SITL, `log_mode = while_armed` | arm, fly, land; wait 25 s; arm, fly, land | two complete `.bin` files, each with exactly one `ARMED` and one `DISARMED` event; arming is never refused for logging; the flight data equals the autopilot's own SD-card log, or the differences are listed as gaps | SITL |
| A12 / latency | SITL, client streaming at 50 Hz | 5 min | ≤ 10 ms p99, ≤ 15 ms max from ROS receipt to MAVLink write | SITL |
| A13 / R10 | flying in GUIDED with the custom controller engaged | gateway killed and restarted | restarts in S1 → S2a; sends no command; publishes the observed state; the autopilot keeps flying (stock target after 200 ms) | SITL |
| A14 / end to end | SITL | the flight runner and trajectory streamer fly the trajectory battery over the gateway | trajectory and drag-rejection checks pass at parity with the DDS path | VM |
| A15 / replay | the A14 run's copper log | replay gate | bit-identical; the negative control fails | replay |
| A16 / lifecycle | running | SIGTERM | `STOP` sent, file closed, exit code 0 | daemon |
| A17 / R11, G2 | S3, armed, airborne | holder sends DISARM | reply `in_flight`; no MAVLink output. Same request with state 1600 ms old → `state_unknown` | unit |
| A18 / R11, G1–G6 | S3 | every command kind × {landed, airborne} × {armed, disarmed} × {mode} | the result matches table G for every pair; no force value ever appears in an output frame | unit (exhaustive) |
| A19 / R12, G7 | S3, airborne in GUIDED | setpoints before ENGAGE is acknowledged and reported, then after | dropped `not_engaged`, then forwarded | unit + SITL |
| A21 / R14, HB | S3, airborne, route verified at t | no further routes | heartbeats continue through t + 9999 ms; none after t + 10 000 ms; in SITL the autopilot enters the landing sequence (AUTO_RTL) about 5 s later, flies the route and lands at the route end | unit + SITL |
| A22 / R14 | GCS attached | GCS sends frames with system id 245 | dropped by the relay, counted; the failsafe is not masked | transport |
| A23 / R15 | U1 active A | the autopilot answers the slot-B write with `MISSION_ACK ERROR`, or one read-back item differs | U1 still active A; pointer untouched; a failsafe now flies A | unit + SITL |
| A24 / R15 | U4 | pointer write times out | U0; the retry restores a verified pointer; heartbeat follows HB | unit |
| A25 / R16 | flying the route in AUTO or AUTO_RTL | new routes arrive | no mission writes; the routes queue; status shows `paused_auto` | unit |
| A26 / R17, T4p | `mission_executive` holds the lease with ARM pending | `contingency_manager` acquires, then a default client acquires | contingency granted; the old pending command → `preempted`; later requests on the old lease → `preempted`; the default client → `held` | unit |
| A27 / G8 | SITL, airborne, route verified | contingency manager: acquire, EXECUTE_CONTINGENCY | accepted; AUTO_RTL; the vehicle flies the route and lands | SITL |
| A28 / RV | — | routes with a bad frame, 31 points, NaN, a point beyond 2 km, a low point | each rejected with its RV reason; nothing uploaded | unit |
| A29 / RV source | `route_source = contingency_manager_only` | a valid route from `trajectory_streamer`, then the same route from `contingency_manager` | first rejected `unauthorized_source`, nothing uploaded; second uploaded. With `route_source = any`, both are uploaded | unit |
| A31 / R18 | SITL flight over the gateway with `link_log_enabled` false | count gateway-sent setpoints, commands and mission items (gateway status counters) against the DataFlash `.bin` | every sent setpoint `seq` has one `FSP`; every command one `MAVC`; every stored item one `MISW`; no `.tlog` file exists and no link-log thread runs | SITL |
| A30 / R18 | SITL flight over the gateway with `link_log_enabled` true: takeoff, trajectory, one route upload every 5 s, landing | compare the `.tlog` with the DataFlash `.bin` | every sent `FLAT_SETPOINT` `seq` has one `FSP` with identical values. Every sent `COMMAND_LONG` has one `MAVC`. Every stored mission item has one `MISW`. The `TIMESYNC` offset joins records within 2 ms. `link_log_dropped` = 0 | SITL |
| A20 / R13 | SITL, logging, a GCS downloading all parameters | log disk made read-only, or the GCS socket blocked, for 10 s | setpoint latency stays within A12; the link reader never stalls; the log gap is recorded | SITL |

An exhaustive state × event table and a seeded randomized trace check R1,
R2, R4 and R5 at the unit level.

## Open decisions

| Decision / assumption | Owner | Blocks implementation? | Resolution / evidence needed |
|-----------------------|-------|------------------------|------------------------------|
| Dialect location | Andrew | resolved (rev 2) | Fork `goromal/mavlink`; ArduPilot submodule and gateway build from the same revision |
| Message ids | Andrew | resolved (rev 2) | `FLAT_SETPOINT` 42600, `INDI_CONTROLLER_STATUS` 42601 |
| GCS commands blocked while a client holds the lease? | Andrew | resolved (rev 2) | Never |
| Telemetry log (`.tlog`) | Andrew | resolved (rev 6) | Available behind `link_log_enabled`, off for now. The DataFlash coverage in LC is always on |
| MAVLink 2 signing on the autopilot link | Andrew | resolved (rev 2) | Not now; revisit at hardware bring-up |
| Trajectory streamer and flight runner | Andrew | resolved (rev 2) | Plain ROS 2 nodes, to be replaced by more capable services later |
| Clock for trajectory timing: autopilot time from `vehicle_state` or ROS time | Andrew | resolved (rev 7) | Autopilot time: `autopilot_time_boot_ms`, extrapolated between messages, so feedforward phasing follows the simulator if it runs slow |
| How the flight runner and the trajectory streamer share authority | Andrew | resolved (rev 7) | The runner acquires the lease and hands its `lease_id` to the streamer, which stamps setpoints with it. A lease is a token, not a node identity, so no gateway change |
| Research tools that need raw MAVLink (stock GUIDED-target baseline, probes) | Andrew | resolved (rev 7) | They connect through the GCS relay, which serves every recent sender. They are not lease holders; like any GCS they are never blocked |
| `INDI_CONTROLLER_STATUS` is new firmware scope (needed by G7 and I6) | Andrew | resolved (rev 5) | Approved |
| The gateway is the autopilot's failsafe GCS (`MAV_GCS_SYSID 245`). Losing the operator's GCS link triggers no failsafe; MAVLink joystick and RC override from the operator's GCS are ignored; the physical RC transmitter is unaffected | Andrew | resolved (rev 4) | Accepted |
| GCS mission uploads | Andrew | resolved (rev 4) | The gateway re-lays its mission on the next route, overwriting the operator's, and reports `gcs_mission_overwrite` |
| Who may publish contingency routes | Andrew | resolved (rev 4) | Config `route_source`: `any`, or the reserved contingency id only (default) |
| Standard pose and TF output | Andrew | resolved (rev 7) | The gateway publishes them (I18): it owns the vehicle state, and generic tools (Foxglove, rosbag consumers) need standard types. Client-specific visualisation stays with the clients |
| Flight session as the unit of log retrieval | Andrew | resolved (rev 7) | The gateway records arming sessions (I19); a drone-side index and a pull tool select each service's files by session |
| Reserved ids are self-declared by clients | Andrew | no: SITL; yes: hardware | Authenticate at hardware bring-up (SROS2 or configured node names) |
| TAKEOFF requires a fresh verified route (G3) | Andrew | resolved (rev 4) | Accepted |
| DataFlash stream lifetime | Andrew | resolved (rev 7) | Open whenever the link is up; `while_armed` cuts one file per arming session (rule LG). Found in SITL: ArduPilot's MAVLink log backend fails the arming check unless it is streaming |
| Route item encoding | Andrew | resolved (rev 7) | Items are written as ArduPilot reads them back (waypoint parameters 0, `NAV_LAND` `param4` 1); found in SITL |
