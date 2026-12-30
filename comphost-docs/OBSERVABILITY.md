# Observability

CompHost can push how its server and its stacks are doing to an observability
stack such as Prometheus and Grafana: processor, memory, disks and network,
every minute, over OTLP (the OpenTelemetry protocol). Nothing has to be
installed on the server, and no port has to be opened on it.

- [Set it up](#set-it-up)
- [Several servers](#several-servers)
- [Leave stacks out](#leave-stacks-out)
- [Metrics](#metrics)
- [Example queries](#example-queries)
- [When the destination is down](#when-the-destination-is-down)
- [Limits](#limits)

---

## Set it up

**Settings → Observability → Add Destination.** Enter the address and how to sign
in, and choose **Server Metrics**, **Stack Metrics** or both. **Send Now and
Check** in the list sends the current figures right away and says what the other
side answered.

The address is the OTLP one over HTTP, without `/v1/metrics`:

| Destination | Address | Sign-in |
|---|---|---|
| Prometheus | `https://prometheus.example.com/api/v1/otlp` | As in its `web.yml`, or in the proxy in front of it |
| Grafana Cloud | `https://otlp-gateway-<region>.grafana.net/otlp` | User: the instance ID. Password: an access policy token that may write metrics |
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

- Use `https://` outside your own network. With `http://` the password can be
  read on the way.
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
- The other servers need CompHost 1.4.0 or later. An older one is named under
  **Paired Instances** until it's updated, and then gets the destinations by
  itself.
- **Fleet** shows which server can't deliver its metrics.
- Which stacks are left out isn't copied: each server has its own stacks.

---

## Leave stacks out

The metrics of all stacks are sent, also of those you add later. An admin can
leave one out on its page (**Observability → Send This Stack's Metrics**), or
several under **Settings → Observability → Choose Stacks**. The choice goes along
when the stack is moved, copied, restored as a new one or taken over by a
standby. What was sent before stays at the destination.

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

---

## When the destination is down

CompHost keeps the figures of the last 30 minutes and sends them, in order, once
the destination answers again. What's older is dropped. It tries again after half
a minute and then less often, at most every five minutes, or when the destination
asks it to.

The list in **Settings → Observability** says when it last worked and why it fails. After
three minutes the server is also marked in **Fleet**.

---

## Limits

- Logs aren't sent yet.
- Only OTLP over HTTP, not over gRPC.
- Only the disks CompHost can see: Docker's, and those with the stacks folder and
  CompHost's data. Other disks of the server, such as a mounted NAS, aren't
  measured; a folder on them that a stack mounts is, in that stack's storage.
- Only containers of stacks in CompHost, and only while they run.
- With the [docker-socket-proxy overlay](FEATURES.md) the storage per stack is
  missing: it doesn't let CompHost ask Docker for it.
