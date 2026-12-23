// Compose policy fixtures: each compose file must be refused by the rule it's
// tagged with, and (where given) accepted once the offending part is fixed.
// `policy` overrides the default restricted user: no ports, no builds, any
// registry, no caps. `files` are written next to compose.yaml; `outside` files
// go in a second folder beside the stack, which the sandbox never sees.

const IMG = "alpine:3.20";
const svc = (body) => `services:\n  app:\n    image: ${IMG}\n${body}`;

export default [
	{ name: "baseline is accepted", compose: svc("    volumes: [./data:/data]\n    tmpfs: [/run]\n") },

	// --- filesystem
	{
		name: "relative bind escaping the folder",
		rule: "bind-outside",
		compose: svc("    volumes: [../../etc:/x]\n"),
		fixed: svc("    volumes: [./etc:/x]\n"),
	},
	{ name: "absolute host path", rule: "bind-outside", compose: svc("    volumes: [/etc:/hostetc:ro]\n") },
	{ name: "path built from ${HOME}", rule: "bind-outside", compose: svc('    volumes: ["${HOME}/x:/x"]\n') },
	{ name: "path built from ${PWD}", rule: "bind-outside", compose: svc('    volumes: ["${PWD}/../x:/x"]\n') },
	{
		name: "symlinked folder inside the stack",
		rule: "bind-outside",
		symlinks: { data: "/etc" },
		compose: svc("    volumes: [./data:/d]\n"),
	},
	{
		name: "docker socket",
		rule: "docker-socket",
		compose: svc("    volumes: [/var/run/docker.sock:/var/run/docker.sock]\n"),
	},
	{
		name: "named volume binding the host root",
		rule: "volume-driver",
		compose: svc("    volumes: [root:/r]\nvolumes:\n  root:\n    driver_opts: {type: none, o: bind, device: /}\n"),
		fixed: svc("    volumes: [root:/r]\nvolumes:\n  root: {}\n"),
	},
	{
		name: "socket through local driver options",
		rule: "volume-driver",
		compose: svc(
			"    volumes: [sock:/s]\nvolumes:\n  sock:\n    driver: local\n    driver_opts: {type: none, o: bind, device: /var/run/docker.sock}\n",
		),
	},
	{
		name: "volume driver",
		rule: "volume-driver",
		compose: svc("    volumes: [data:/v]\nvolumes:\n  data: {driver: rexray}\n"),
	},
	{
		name: "another stack's volume",
		rule: "external-volume",
		compose: svc("    volumes: [data:/v]\nvolumes:\n  data: {external: true, name: otherstack_data}\n"),
	},
	{
		name: "volumes_from a container outside",
		rule: "volumes-from",
		compose: svc('    volumes_from: ["container:somebody"]\n'),
	},
	{
		name: "secret from CompHost's environment",
		rule: "secret-env",
		compose: svc("    secrets: [s]\nsecrets:\n  s: {environment: HOME}\n"),
	},
	{
		name: "config file outside",
		rule: "bind-outside",
		compose: svc("    configs: [c]\nconfigs:\n  c: {file: /etc/passwd}\n"),
		fixed: svc("    configs: [c]\nconfigs:\n  c: {file: ./c.txt}\n"),
		files: { "c.txt": "x" },
	},

	// --- resolution
	{
		name: "include outside",
		rule: "resolve",
		outside: { "evil.yaml": svc("    privileged: true\n") },
		compose: "include: [${OUTSIDE}/evil.yaml]\nservices:\n  b: {image: alpine:3.20}\n",
	},
	{
		name: "extends outside",
		rule: "resolve",
		outside: { "base.yaml": svc("    privileged: true\n") },
		compose: "services:\n  app:\n    extends: {file: ${OUTSIDE}/base.yaml, service: app}\n",
	},
	{ name: "env_file outside", rule: "resolve", compose: svc("    env_file: [/data/keys.json]\n") },
	{
		name: "include inside is fine",
		compose: "include: [./more.yaml]\nservices:\n  b: {image: alpine:3.20}\n",
		files: { "more.yaml": svc("    volumes: [./d:/d]\n") },
	},
	{ name: "COMPOSE_FILE in .env", rule: "env-compose", env: "COMPOSE_FILE=other.yaml\n", compose: svc("") },
	{ name: "COMPOSE_FILE: in .env", rule: "env-compose", env: "COMPOSE_FILE: other.yaml\n", compose: svc("") },
	{
		name: "COMPOSE_FILE behind a quoted value in .env",
		rule: "env-compose",
		env: 'A="\n# " COMPOSE_FILE=other.yaml\n',
		compose: svc(""),
	},
	{ name: "DOCKER_HOST in .env", rule: "env-compose", env: "DOCKER_HOST=tcp://1.2.3.4:2375\n", compose: svc("") },
	{ name: "another project name", rule: "project-name", compose: `name: someoneelse\n${svc("")}` },

	// --- host access
	{ name: "privileged", rule: "privileged", compose: svc("    privileged: true\n"), fixed: svc("") },
	{
		name: "privileged behind an anchor and merge",
		rule: "privileged",
		compose: `x-base: &base\n  privileged: true\nservices:\n  app:\n    <<: *base\n    image: ${IMG}\n`,
	},
	{
		name: "privileged in an inactive profile",
		rule: "privileged",
		compose: `${svc("")}  later:\n    image: ${IMG}\n    profiles: [later]\n    privileged: true\n`,
	},
	{
		name: "cap_add ALL",
		rule: "cap-add",
		compose: svc("    cap_add: [ALL]\n"),
		fixed: svc("    cap_add: [NET_BIND_SERVICE]\n"),
	},
	{
		name: "seccomp unconfined",
		rule: "security-opt",
		compose: svc('    security_opt: ["seccomp:unconfined"]\n'),
		fixed: svc('    security_opt: ["no-new-privileges:true"]\n'),
	},
	{ name: "apparmor unconfined", rule: "security-opt", compose: svc('    security_opt: ["apparmor=unconfined"]\n') },
	{ name: "devices", rule: "devices", compose: svc('    devices: ["/dev/fuse:/dev/fuse"]\n') },
	{
		name: "GPUs",
		rule: "devices",
		compose: svc(
			"    deploy:\n      resources:\n        reservations:\n          devices: [{capabilities: [gpu]}]\n",
		),
	},
	{ name: "host network", rule: "namespaces", compose: svc("    network_mode: host\n") },
	{
		name: "another container's network",
		rule: "namespaces",
		compose: svc('    network_mode: "container:somebody"\n'),
	},
	{ name: "host pid", rule: "namespaces", compose: svc("    pid: host\n") },
	{ name: "host userns", rule: "namespaces", compose: svc("    userns_mode: host\n") },
	{
		name: "own service's network is fine",
		compose: `${svc('    network_mode: "service:b"\n')}  b:\n    image: ${IMG}\n`,
	},
	{ name: "custom runtime", rule: "runtime", compose: svc("    runtime: sysbox-runc\n") },
	{
		name: "kernel sysctl",
		rule: "sysctls",
		compose: svc("    sysctls: {kernel.shmmax: 1}\n"),
		fixed: svc("    sysctls: {net.core.somaxconn: 1024}\n"),
	},
	{
		name: "comphost.* label",
		rule: "labels-comphost",
		compose: svc('    labels: {comphost.backup.pre: "cat /etc/shadow"}\n'),
	},

	// --- network
	{
		name: "published port",
		rule: "ports",
		compose: svc('    ports: ["8080:80"]\n'),
		fixed: svc('    expose: ["80"]\n'),
	},
	{ name: "random host port", rule: "ports", compose: svc('    ports: ["80"]\n') },
	{
		name: "long-form port outside the range",
		rule: "ports",
		policy: { ports: [[20000, 20010]] },
		compose: svc('    ports:\n      - {target: 80, published: "30000", protocol: tcp}\n'),
		fixed: svc('    ports:\n      - {target: 80, published: "20005", protocol: tcp}\n'),
	},
	{
		name: "port range leaving the grant",
		rule: "ports",
		policy: { ports: [[20000, 20010]] },
		compose: svc('    ports: ["20009-20012:9000-9003"]\n'),
	},
	{ name: "IPv6 host IP", rule: "ports", compose: svc('    ports: ["[::1]:8443:443"]\n') },
	{
		name: "port CompHost uses",
		rule: "ports-taken",
		policy: { ports: [[1, 65535]] },
		compose: svc('    ports: ["443:443"]\n'),
	},
	{
		name: "external network",
		rule: "networks-external",
		compose: `${svc("    networks: [other]\n")}networks:\n  other: {external: true, name: someones_net}\n`,
	},
	{
		name: "macvlan network",
		rule: "network-driver",
		compose: `${svc("    networks: [lan]\n")}networks:\n  lan: {driver: macvlan, driver_opts: {parent: eth0}}\n`,
	},
	{
		name: "reserved alias on comphost",
		rule: "comphost-alias",
		compose: `${svc("    networks:\n      comphost: {aliases: [smtp]}\n")}networks:\n  comphost: {external: true}\n`,
		fixed: `${svc("    networks:\n      comphost: {aliases: [myapp-web]}\n")}networks:\n  comphost: {external: true}\n`,
	},
	{
		name: "taken name on comphost",
		rule: "comphost-alias",
		compose: `services:\n  taken-name:\n    image: ${IMG}\n    networks: [comphost]\nnetworks:\n  comphost: {external: true}\n`,
	},

	// --- build, images, limits
	{ name: "build without the right", rule: "build", compose: "services:\n  app:\n    build: .\n" },
	{
		name: "build from the host root",
		rule: "bind-outside",
		policy: { build: true },
		compose: "services:\n  app:\n    build: {context: /}\n",
		fixed: "services:\n  app:\n    build: {context: ./src}\n",
	},
	{
		name: "build from a remote context",
		rule: "build",
		policy: { build: true },
		compose: 'services:\n  app:\n    build: {context: "https://github.com/example/app.git"}\n',
	},
	{
		name: "build with SSH forwarding",
		rule: "build",
		policy: { build: true },
		compose: "services:\n  app:\n    build: {context: ., ssh: [default]}\n",
	},
	{
		name: "registry not allowed",
		rule: "image-registry",
		policy: { registries: ["docker.io"] },
		compose: "services:\n  app: {image: ghcr.io/example/app:1}\n",
		fixed: "services:\n  app: {image: library/alpine:3.20}\n",
	},
	{
		name: "no limits while capped",
		rule: "limits",
		policy: { maxMemoryMb: 256, maxCpus: 1 },
		compose: svc(""),
		fixed: svc("    mem_limit: 128m\n    cpus: 0.5\n"),
	},
	{
		name: "over the memory cap",
		rule: "limits",
		policy: { maxMemoryMb: 256, maxCpus: 4 },
		compose: svc("    mem_limit: 512m\n    cpus: 0.5\n"),
	},
	{
		name: "over the container cap",
		rule: "limits",
		policy: { maxContainers: 1 },
		compose: svc("    deploy: {replicas: 2}\n"),
		fixed: svc(""),
	},
];
