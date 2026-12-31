# Observability

CompHost can push how its server and its stacks are doing to an observability
stack such as Prometheus, Loki and Grafana: processor, memory, disks and network
every minute, and what the stacks log as it's written. It uses OTLP (the
OpenTelemetry protocol). Nothing has to be installed on the server, and no port
has to be opened on it.

- [Set it up](#set-it-up)
- [Several servers](#several-servers)
- [What each stack sends](#what-each-stack-sends)
- [Metrics](#metrics)
- [Logs](#logs)
- [Example queries](#example-queries)
- [When the destination is down](#when-the-destination-is-down)
- [Limits](#limits)

---

## Set it up

**Settings → Observability → Add Destination.** Enter the address and how to sign
in, and choose what goes there: **Server Metrics**, **Stack Metrics**, **Stack
Logs**. **Send Now and Check** in the list sends the current figures and a test
line right away and says what the other side answered.

If metrics and logs go to different places, such as Prometheus and Loki, add
both, each with what it takes.

The address is the OTLP one over HTTP, without `/v1/metrics` or `/v1/logs`:

| Destination | Address | Sign-in |
|---|---|---|
| Prometheus | `https://prometheus.example.com/api/v1/otlp` | As in its `web.yml`, or in the proxy in front of it |
| Loki | `https://loki.example.com/otlp` | As in the proxy in front of it; Loki has none of its own. With tenants, also the extra header `X-Scope-OrgID: <tenant>` |
| Grafana Cloud | `https://otlp-gateway-<region>.grafana.net/otlp` | User: the instance ID. Password: an access policy token that may write metrics and logs |
| Grafana Mimir | `https://mimir.example.com/otlp` | User and password; with tenants, also the extra header `X-Scope-OrgID: <tenant>` |
| OpenTelemetry Collector, Grafana Alloy | `https://collector.example.com:4318` | As set up in its receiver |

Prometheus takes OTLP only when it's told to. Start it with
`--web.enable-otlp-receiver`; for a user and password also with
`--web.config.file=/etc/prometheus/web.yml`:

```yaml
# web.yml: the password as a bcrypt hash (htpasswd -nBC 10 comphost)
basic_auth_users:
  comphost: $2y$10$...
```

Loki 3 takes OTLP as it comes. An older configuration needs
`allow_structured_metadata: true` and a schema of version 13 with the `tsdb`
index.

- Use `https://` outside your own network. With `http://` the password and the
  logs can be read on the way.
- An observability stack that runs on the same server can be reached by its
  container name, such as `http://prometheus:9090/api/v1/otlp`, when it shares a
  Docker network with CompHost. `localhost` is CompHost's own container and is
  refused.
- Passwords, tokens and extra headers are stored encrypted and never shown again.
  If you change the address to another server, enter them again.

---

## Several servers

Set the destinations up once, on the server that is the master, and copy them:
**Settings → Paired Instances → Keep in Sync**, tick **Observability**. The other
servers get the destinations with their sign-in, and later changes too. There
they are read-only; a destination a server has of its own stays as it is.

- Each server sends for itself, straight to the destination, so it has to be able
  to reach it.
- `instance` in Prometheus tells the servers apart. It's the **Server Name** from
  **Settings → General**, or the Docker host's name if that's empty, so give each
  server a name of its own. After a change of name the figures go on under the
  new one.
- The other servers need CompHost 1.4.0 or later for metrics and 1.5.0 for logs.
  Update them before you add a destination for logs: 1.4.0 takes it for one
  without anything to send and says it fails. Once updated, they send by
  themselves.
- **Fleet** shows which server can't deliver.
- What each stack sends isn't copied: each server has its own stacks.

---

## What each stack sends

All stacks send their metrics and logs, also those you add later. An admin can
change that for one on its page (**Observability**), or for several under
**Settings → Observability → Choose What Stacks Send**:

| | |
|---|---|
| **Metrics and Logs** | Everything a destination takes. The default |
| **Metrics Only** | Its logs stay here |
| **Nothing** | It's left out |

The choice goes along when the stack is moved, copied, restored as a new one or
taken over by a standby. What was sent before stays at the destination. What a
stack writes while its logs aren't sent isn't sent later either.

**The stack that receives the logs** (Loki itself, or the collector in front of
it, when CompHost runs it too) only sends its metrics unless you choose otherwise:
its own logs would make each line sent write the next one. CompHost knows it by
the destination's address: a domain of a proxy host here, or the name or address of
one of its containers. If the address is the server's own IP, set that stack to
**Metrics Only** yourself.

---

## Metrics

Names follow OpenTelemetry's conventions where it has any. Prometheus turns dots
into underscores and adds the unit, as in the second column.

Every value belongs to `service.name` = `comphost` (`job` in Prometheus) and
`service.instance.id` = the server's name (`instance`). The Docker host's name
and CompHost's version are in `target_info`.

**Server**

| Metric | In Prometheus | |
|---|---|---|
| `system.filesystem.limit` | `system_filesystem_limit_bytes` | Size of each disk (`system.filesystem.mountpoint`) |
| `system.filesystem.usage` | `system_filesystem_usage_bytes` | By `system.filesystem.state`: `used`, `free`, `reserved` |
| `system.memory.limit` | `system_memory_limit_bytes` | Memory in total |
| `system.memory.linux.available` | `system_memory_linux_available_bytes` | What programs can still get |
| `system.memory.usage` | `system_memory_usage_bytes` | By `system.memory.state`: `used`, `free`, `buffers`, `cached` |
| `system.cpu.time` | `system_cpu_time_seconds_total` | Processor time of all cores, by `cpu.mode`: `user`, `system`, `idle`, `iowait`… |
| `system.cpu.logical.count` | `system_cpu_logical_count` | Cores |
| `system.cpu.load_average.1m`, `.5m`, `.15m` | `system_cpu_load_average_1m`… | Load |
| `system.uptime` | `system_uptime_seconds` | Time since the start |

**Stacks, per container** — each with `comphost.stack`, `comphost.service` and
`container.name`

| Metric | In Prometheus | |
|---|---|---|
| `container.cpu.time` | `container_cpu_time_seconds_total` | Processor time used |
| `container.memory.working_set` | `container_memory_working_set_bytes` | Memory in use, as `docker stats` shows it |
| `container.memory.usage` | `container_memory_usage_bytes` | The same with cached files |
| `container.memory.available` | `container_memory_available_bytes` | Left until its limit; only for containers that have one |
| `container.network.io` | `container_network_io_bytes_total` | By `network.io.direction`: `receive`, `transmit` |
| `container.disk.io` | `container_disk_io_bytes_total` | By `disk.io.direction`: `read`, `write` |

**Stacks, on disk**

| Metric | In Prometheus | |
|---|---|---|
| `comphost.stack.storage.usage` | `comphost_stack_storage_usage_bytes` | By `comphost.stack`, `comphost.storage.type` (`volume`, `folder`, `container` for what a container wrote itself) and `comphost.storage.name`. The sum is what the stack keeps on disk, without its images. |

Volumes and containers' own files are measured every ten minutes, mounted folders
every hour; in between the last figure is sent.

---

## Logs

Every line the containers of your stacks write to their output arrives within
about five seconds, whichever log driver they use. Sending starts with the lines
written after you switched it on.

Loki makes these labels of what CompHost sends:

| Label | |
|---|---|
| `service_namespace` | The stack |
| `service_name` | The service in its compose file |
| `container_name` | The container |
| `service_instance_id` | The server, as `instance` in Prometheus |

`log_iostream` (`stdout` or `stderr`) is in each line's structured metadata, and
Loki adds the level it finds in the line as `detected_level`.

- **Private data:** logs can contain passwords and personal data. They leave the
  server, and everyone who can read them in Grafana sees them.
- A line longer than 250 KB is cut, because Loki refuses it otherwise. Empty lines
  aren't sent.
- Each line is an entry of its own, also those of a stack trace.
- Containers with the log driver `none` have nothing to send.

---

## Example queries

For Prometheus (PromQL), for example in a Grafana panel:

```promql
# Free space on each disk, in percent
100 * sum by (instance, system_filesystem_mountpoint) (system_filesystem_usage_bytes{system_filesystem_state="free"})
    / sum by (instance, system_filesystem_mountpoint) (system_filesystem_limit_bytes)

# Memory in use on each server, in percent
100 * (1 - system_memory_linux_available_bytes / system_memory_limit_bytes)

# Processor use of each server, in percent
100 * (1 - sum by (instance) (rate(system_cpu_time_seconds_total{cpu_mode=~"idle|iowait"}[5m]))
         / sum by (instance) (rate(system_cpu_time_seconds_total[5m])))

# Load per core
system_cpu_load_average_5m / system_cpu_logical_count

# Cores each stack uses
sum by (instance, comphost_stack) (rate(container_cpu_time_seconds_total[5m]))

# Memory each stack uses
sum by (instance, comphost_stack) (container_memory_working_set_bytes)

# What each stack keeps on disk
sum by (instance, comphost_stack) (comphost_stack_storage_usage_bytes)

# A server that stopped sending: nothing for 5 minutes, though there was within the last day
max_over_time(system_uptime_seconds[1d]) unless system_uptime_seconds
```

`rate()` needs at least two values, so give it 5 minutes or more.

For Loki (LogQL):

```logql
# Everything a stack writes
{service_namespace="shop"}

# One service on one server, only errors
{service_instance_id="alpha", service_namespace="shop", service_name="web"} | detected_level="error"

# What containers write to stderr
{service_namespace="shop"} | log_iostream="stderr"

# Lines per second of each stack
sum by (service_instance_id, service_namespace) (rate({service_namespace!=""}[5m]))
```

---

## When the destination is down

**Metrics:** CompHost keeps the figures of the last 30 minutes and sends them, in
order, once the destination answers again. What's older is dropped. What it
refuses for good, such as a wrong password, isn't sent again.

**Logs** wait where Docker keeps them. Once the destination takes lines again,
CompHost goes on from the last one it accepted, up to a day back, also after a
restart of CompHost. That includes a wrong password or address: correct it, and
what was written meanwhile is sent. Lines are lost when Docker has discarded them:

- A container that's replaced takes its log with it. An update or a changed compose
  file does that.
- Docker keeps a limited size per container, depending on its log driver's
  settings (`local`: 100 MB, `json-file`: no limit unless you set one).

It tries again after some seconds and then less often, at most every five minutes,
or when the destination asks it to.

The list in **Settings → Observability** says when it last worked and why it fails. After
three minutes the server is also marked in **Fleet**.

---

## Limits

- Only OTLP over HTTP, not over gRPC.
- Only the disks CompHost can see: Docker's, and those with the stacks folder and
  CompHost's data. Other disks of the server, such as a mounted NAS, aren't
  measured; a folder on them that a stack mounts is, in that stack's storage.
- Only containers of stacks in CompHost, and not those of a `docker compose run`.
  Metrics come only from those that run.
- With the [docker-socket-proxy overlay](FEATURES.md) the storage per stack is
  missing: it doesn't let CompHost ask Docker for it.
