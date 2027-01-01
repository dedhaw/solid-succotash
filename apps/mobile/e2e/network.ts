/** Networks that misbehave, which a phone meets more often than a laptop. */
import { connect, createServer, type Server, type Socket } from "node:net";

async function listen(server: Server): Promise<string> {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return `http://127.0.0.1:${address.port}`;
}

/** The way to a daemon, which can be cut without either end hearing of it. */
export class Link {
  url = "";
  private readonly server: Server;
  private pairs: [Socket, Socket][] = [];
  private refusing = false;

  constructor(private target: string) {
    this.server = createServer((near) => {
      if (this.refusing) {
        near.destroy();
        return;
      }
      const far = connect(Number(new URL(this.target).port), "127.0.0.1");
      this.pairs.push([near, far]);
      near.pipe(far);
      far.pipe(near);
      for (const socket of [near, far]) {
        socket.on("error", () => {});
        socket.on("close", () => {
          if (!this.pairs.some((pair) => pair.includes(socket))) return;
          near.destroy();
          far.destroy();
        });
      }
    });
  }

  static async to(target: string): Promise<Link> {
    const link = new Link(target);
    link.url = await listen(link.server);
    return link;
  }

  /**
   * Every connection there is goes dead and stays open, as the sockets of an
   * app iOS put to sleep. New ones work.
   */
  killSilently(): void {
    const dead = this.pairs;
    this.pairs = [];
    for (const [near, far] of dead) {
      near.unpipe(far);
      far.unpipe(near);
      near.resume();
      far.destroy();
    }
  }

  /** Refuses connections, as while the VPN is still coming up, or takes them again. */
  refuse(refusing: boolean): void {
    this.refusing = refusing;
    if (!refusing) return;
    for (const [near, far] of this.pairs) {
      near.destroy();
      far.destroy();
    }
  }

  /** Another daemon is at this address from now on. */
  leadTo(target: string): void {
    this.target = target;
    for (const [near] of this.pairs) near.destroy();
  }

  async close(): Promise<void> {
    this.refuse(true);
    this.server.close();
  }
}

/**
 * A server that says `answer` to everything, or takes the connection and says
 * nothing. With `ends` false it keeps the connection open after that.
 */
export async function strangeServer(
  answer: string | null,
  ends = true,
): Promise<{ url: string; close: () => void }> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("data", () => {
      if (answer === null) return;
      if (ends) socket.end(answer);
      else socket.write(answer);
    });
  });
  const url = await listen(server);
  return {
    url,
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}
