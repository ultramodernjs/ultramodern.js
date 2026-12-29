export default {
  'POST /api/getInfo': { data: [1, 2, 3, 4] },

  '/api/getExample': { id: 1 },

  'GET /api/addInfo': (_req: unknown, res: { end(body: string): void }) => {
    setTimeout(() => {
      res.end('delay 2000ms');
    }, 2000);
  },
};
