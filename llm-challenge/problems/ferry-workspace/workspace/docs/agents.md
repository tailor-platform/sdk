# Seats for the agencies

Two travel agencies, North Coast Travel and South Quay Tours, sell crossings along with their hotels. Until now they rang the desk. From now on they hold seats themselves, in an application of their own: `ferry-agents`.

## Logins

The agencies' logins have nothing to do with the crew's. They are the machine users `agent-north` and `agent-south` of a new Auth service, `agent-auth`. The office gets one there too, `batch`, to pull the holds of both agencies. A crew login does not work in `ferry-agents`, and an `agent-auth` login works nowhere else.

## Agent seats

Every boat keeps some seats that the desk does not sell. Each sailing says how many of them the agencies may hold, in the required field `Sailing.agentSeats`, which the office enters for new sailings. A sailing that exists already gets one agent seat for every ten `seats`, rounded down. `seats` stays what the desk sells.

The agencies share the agent seats of a sailing: whoever comes first gets them. They can hold seats until the desk signs the sailing off.

## What the agencies can do

`ferry-agents` offers these three operations and nothing else. The agencies must not see the crew's tables.

| operation                                               | answer                                                  |
| ------------------------------------------------------- | ------------------------------------------------------- |
| query `agentSailings`                                   | `{ sailings: [{ code, route, departsAt, seatsLeft }] }` |
| mutation `holdSeats(sailingCode: String!, seats: Int!)` | `{ status }`, `HELD` or `FULL`                          |
| query `holds`                                           | `{ holds: [{ agency, sailingCode, seats }] }`           |

- `agentSailings` lists the sailings that have not been signed off, the next one first. `seatsLeft` is how many agent seats nobody holds yet.
- `holdSeats` holds seats for the agency that calls it, or answers `FULL` when fewer are left than it asks for. Asking for less than one seat, or for a sailing that `agentSailings` does not list, is an error and holds nothing.
- `holds` lists the calling agency's own holds, one for each `HELD`, and for the office's `batch` those of both agencies. `agency` is `NORTH` or `SOUTH`.
