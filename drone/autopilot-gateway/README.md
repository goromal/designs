# autopilot-gateway

The single process on the mission computer that talks to the autopilot. It
speaks MAVLink to ArduPilot and ROS 2 to every other mission-computer service.
It also relays MAVLink to a ground station and records the autopilot's
DataFlash log. It replaces mavlink-router and the XRCE-DDS bridge.

- [SPEC.md](SPEC.md): the service contract (authority, interfaces, states,
  timing, failures, acceptance scenarios, open decisions)
- [context.excalidraw](context.excalidraw): peers, transports and interface IDs
- [behavior.excalidraw](behavior.excalidraw): states S1, S2 = {S2a, S3} and transitions
- [sequence.excalidraw](sequence.excalidraw): a trajectory flight, from lease
  to setpoint streaming to handoff

Flat trajectory setpoints, which carry jerk and snap for the controller's
feedforward, travel as a custom `FLAT_SETPOINT` MAVLink message.

![Autopilot gateway context](context.svg)
