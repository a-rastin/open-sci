type PublicIngressOptions = {
  webhook: (request: Request) => Promise<Response>;
  manager: (request: Request) => Promise<Response>;
  privateDrf?: (request: Request) => Promise<Response>;
};

export function createPublicIngress({ webhook, manager }: PublicIngressOptions) {
  return async function handlePublicIngress(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/telegram/webhook") {
      return webhook(request);
    }
    if (pathname === "/managers" || pathname.startsWith("/managers/")) {
      return manager(request);
    }
    return new Response(null, { status: 404 });
  };
}
