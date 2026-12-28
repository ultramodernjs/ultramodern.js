export default function setup({
  addMiddleware,
}: {
  addMiddleware: (name: string) => void;
}) {
  addMiddleware('@koa/api');
}
