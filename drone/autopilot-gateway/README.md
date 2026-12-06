# autopilot-gateway

The single process on the mission computer that talks to the autopilot. It
speaks MAVLink to ArduPilot and ROS 2 to every other mission-computer service.
It also relays MAVLink to a ground station and records the autopilot's
DataFlash log. It replaces mavlink-router and the XRCE-DDS bridge. It also keeps a
contingency route on the autopilot and owns the mission-computer heartbeat:
when the mission computer can no longer be trusted, the autopilot flies that
route on its own.

- [SPEC.md](SPEC.md): the service contract (authority, interfaces, states,
  timing, failures, acceptance scenarios, open decisions)
- [context.excalidraw](context.excalidraw): peers, transports and interface IDs
- [behavior.excalidraw](behavior.excalidraw): states S1, S2 = {S2a, S3} and transitions
- [sequence.excalidraw](sequence.excalidraw): a trajectory flight, from lease
  to setpoint streaming to handoff
- [contingency.excalidraw](contingency.excalidraw): the two-slot contingency
  route upload and the mission-computer heartbeat that triggers the
  autopilot's failsafe

Flat trajectory setpoints, which carry jerk and snap for the controller's
feedforward, travel as a custom `FLAT_SETPOINT` MAVLink message.

![Autopilot gateway context](context.svg)
