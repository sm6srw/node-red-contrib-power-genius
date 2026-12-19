const Dgram = require("dgram");
const Net = require("net");
const EventEmitter = require("events");
const fs = require("fs");
const vm = require("vm");
const helper = require("node-red-node-test-helper");
const server = require("../power-genius-server.js");
const createSocket = Dgram.createSocket;

helper.init(require.resolve("node-red"));

describe("Power Genius discovery", () => {
    let sockets;
    let node;

    beforeEach(async () => {
        sockets = [];
        jest.spyOn(Dgram, "createSocket").mockImplementation(() => {
            const socket = new EventEmitter();
            socket.bind = jest.fn();
            socket.close = jest.fn();
            sockets.push(socket);
            return socket;
        });
        await helper.startServer();
        await helper.load(server, [{
            id: "s", type: "power-genius-server", host: "manual.example",
            port: 4321, autoConnect: true, autoDiscover: true,
        }]);
        node = helper.getNode("s");
        jest.spyOn(node.client, "connect").mockReturnValue(node.client);
    });

    afterEach(async () => {
        await helper.unload();
        await helper.stopServer();
        jest.restoreAllMocks();
    });

    test("ignores invalid broadcasts and connects to the first amplifier with its default port", () => {
        node.connect();
        node.connect();
        expect(Dgram.createSocket).toHaveBeenCalledTimes(1);
        expect(Dgram.createSocket).toHaveBeenCalledWith({ type: "udp4", reuseAddr: true });
        const socket = sockets[0];
        expect(socket.bind).toHaveBeenCalledWith(9008);
        socket.emit("listening");
        for (const packet of [
            "TunerGenius ip=127.0.0.1",
            "PowerGeniusXL ip=bad",
            "PowerGeniusXL port=9008",
            "PowerGeniusXL ip=127.0.0.1 port=",
            "PowerGeniusXL ip=127.0.0.1 port=0",
            "PowerGeniusXL ip=127.0.0.1 port=65536",
            "PowerGeniusXL ip=127.0.0.1 port=9008garbage",
        ]) socket.emit("message", Buffer.from(packet));
        expect(node.client.connect).not.toHaveBeenCalled();

        socket.emit("message", Buffer.from("PowerGeniusXL ip=127.0.0.1 v=3.8.9 serial=123 nickname=Amp\0"));
        socket.emit("message", Buffer.from("PowerGeniusXL ip=127.0.0.2 port=12345"));
        expect(node.client.connect).toHaveBeenCalledTimes(1);
        expect(node.client.connect).toHaveBeenCalledWith(9008, "127.0.0.1");
        expect(socket.close).toHaveBeenCalledTimes(1);
    });

    test("rediscovers and uses the advertised port after a disconnect", () => {
        jest.useFakeTimers();
        try {
            node.updatesEventEmitter.on("closed", () => {});
            node.connect();
            sockets[0].emit("listening");
            sockets[0].emit("message", Buffer.from("PowerGeniusXL ip=127.0.0.1 port=12345"));
            node.client.emit("close");
            jest.advanceTimersByTime(5000);
            sockets[1].emit("listening");
            sockets[1].emit("message", Buffer.from("PowerGeniusXL ip=127.0.0.2 port=23456"));
            expect(node.client.connect).toHaveBeenLastCalledWith(23456, "127.0.0.2");
        } finally {
            jest.useRealTimers();
        }
    });

    test("closes discovery when the node closes before the socket binds", async () => {
        node.connect();
        const socket = sockets[0];
        await helper.unload();
        socket.emit("listening");
        socket.emit("message", Buffer.from("PowerGeniusXL ip=127.0.0.1"));
        expect(socket.close).toHaveBeenCalledTimes(1);
        expect(node.client.connect).not.toHaveBeenCalled();
    });

    test("warns and retries after a discovery socket error", () => {
        jest.useFakeTimers();
        try {
            node.updatesEventEmitter.on("closed", () => {});
            node.connect();
            const warning = jest.spyOn(node, "warn");
            sockets[0].emit("error", new Error("bind failed"));
            expect(warning).toHaveBeenCalledWith("Power Genius discovery failed: bind failed");
            jest.advanceTimersByTime(5000);
            expect(sockets).toHaveLength(2);
            sockets[1].emit("listening");
        } finally {
            jest.useRealTimers();
        }
    });

    test("manual configurations and disabled auto connect do not start discovery", () => {
        node.autoDiscover = false;
        node.connect();
        expect(node.client.connect).toHaveBeenCalledWith(4321, "manual.example");
        node.client.connect.mockClear();
        node.autoDiscover = true;
        node.autoConnect = false;
        node.connect();
        expect(node.client.connect).not.toHaveBeenCalled();
        expect(Dgram.createSocket).not.toHaveBeenCalled();
    });

    test("connects and initializes over real UDP and TCP sockets", async () => {
        const tcp = Net.createServer((client) => {
            client.write("V3.8.9\r\n");
            let buffer = "";
            client.on("data", (chunk) => {
                buffer += chunk.toString();
                const lines = buffer.split("\n");
                buffer = lines.pop();
                for (const line of lines) {
                    const match = /^C(\d+)\|(.*)$/.exec(line);
                    const reply = match[2] === "setup read" ? "nickname=Test_Amp" :
                        match[2] === "status" ? "state=STANDBY" : "";
                    client.write(`R${match[1]}|0|${reply}\r\n`);
                }
            });
        });
        await new Promise((resolve) => tcp.listen(0, "127.0.0.1", resolve));
        const sender = createSocket("udp4");
        try {
            node.client.connect.mockRestore();
            let receiver;
            Dgram.createSocket.mockImplementation((options) => {
                receiver = createSocket(options);
                const bind = receiver.bind.bind(receiver);
                receiver.bind = () => bind(0, "127.0.0.1");
                return receiver;
            });
            const connected = new Promise((resolve) => node.updatesEventEmitter.once("connected", resolve));
            node.connect();
            await new Promise((resolve) => receiver.once("listening", resolve));
            const message = `PowerGeniusXL ip=127.0.0.1 port=${tcp.address().port} v=3.8.9`;
            await new Promise((resolve, reject) => {
                sender.send(message, receiver.address().port, "127.0.0.1", (err) => err ? reject(err) : resolve());
            });
            await connected;
            expect(node.info.name).toBe("Test Amp");
            expect(node.status.state).toBe("STANDBY");
        } finally {
            sender.close();
            await helper.unload();
            await new Promise((resolve) => tcp.close(resolve));
        }
    });
});

test("configuration editor validates and labels manual and automatic addresses", () => {
    const html = fs.readFileSync(require.resolve("../power-genius-server.html"), "utf8");
    const script = html.match(/<script type="text\/javascript">([\s\S]*?)<\/script>/)[1];
    let definition;
    let checked = false;
    let editorOpen = true;
    const checkbox = { get length() { return editorOpen ? 1 : 0; }, is: () => checked };
    const RED = {
        nodes: { registerType: (type, config) => { definition = config; } },
        validators: { number: () => (value) => !Number.isNaN(Number(value)) },
    };
    vm.runInNewContext(script, { RED, $: () => checkbox });
    const hostValid = definition.defaults.host.validate;
    const portValid = definition.defaults.port.validate;
    expect(hostValid.call({ autoDiscover: false }, "")).toBe(false);
    expect(portValid.call({ autoDiscover: false }, "")).toBe(false);
    expect(portValid.call({ autoDiscover: false }, "bad")).toBe(false);
    checked = true;
    expect(hostValid.call({}, "")).toBe(true);
    expect(portValid.call({}, "")).toBe(true);
    editorOpen = false;
    expect(hostValid.call({ autoDiscover: true }, "")).toBe(true);
    expect(definition.label.call({ autoDiscover: true })).toBe("power genius (automatic address)");
    expect(definition.label.call({ host: "example", port: 9008 })).toBe("power genius at example:9008");
});
