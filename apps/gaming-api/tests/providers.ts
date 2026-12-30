import { createServer } from "node:http";
import { startMockProviderServer } from "@mytuums-gaming/providers/mock-server";

/** The provider mock behind a proxy that notes every request and can act during one. */
export async function startProviders() {
  const mock = await startMockProviderServer({ port: 0 });
  const requests: string[] = [];
  const during = new Map<string, () => Promise<void>>();
  const nextAnswer = new Map<string, Response>();

  const server = createServer((request, response) => {
    void (async () => {
      const path = request.url ?? "/";
      const name =
        path
          .split("?")[0]
          ?.split("/")
          .filter((part) => !/^v?\d*$/.test(part))
          .at(-1) ?? "";
      requests.push(name);
      request.setEncoding("utf8");
      let body = "";
      for await (const chunk of request) body += String(chunk);
      await during.get(name)?.();
      const headers = new Headers();
      for (const header of ["authorization", "client-id", "content-type", "x-riot-token"]) {
        const value = request.headers[header];
        if (value !== undefined) headers.set(header, String(value));
      }
      const canned = nextAnswer.get(name);
      nextAnswer.delete(name);
      const answer =
        canned ??
        (await fetch(mock.origin + path, {
          method: request.method,
          headers,
          body: request.method === "POST" ? body : undefined,
          redirect: "manual",
        }));
      response
        .writeHead(answer.status, Object.fromEntries(answer.headers))
        .end(await answer.text());
    })().catch(() => response.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!(address instanceof Object)) throw new Error("The proxy has no port.");
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    /** The last word of each path called, such as "GetOwnedGames", "login" or "token". */
    requests,
    /** Runs while the provider is being asked, before it answers. */
    during,
    /** Answers the next request of that name once, instead of the mock. */
    nextAnswer,
    env: {
      STEAM_API_BASE_URL: origin,
      STEAM_OPENID_ENDPOINT: `${origin}/openid/login`,
      IGDB_API_BASE_URL: origin,
      IGDB_TOKEN_URL: `${origin}/oauth2/token`,
      RIOT_AUTHORIZE_URL: `${origin}/authorize`,
      RIOT_TOKEN_URL: `${origin}/token`,
      RIOT_ACCOUNT_BASE_URL: origin,
      FACEIT_AUTHORIZE_URL: `${origin}/faceit/authorize`,
      FACEIT_TOKEN_URL: `${origin}/faceit/token`,
      FACEIT_USERINFO_URL: `${origin}/faceit/userinfo`,
      FACEIT_API_BASE_URL: origin,
    },
    async close() {
      server.closeAllConnections();
      server.close();
      await mock.close();
    },
  };
}
