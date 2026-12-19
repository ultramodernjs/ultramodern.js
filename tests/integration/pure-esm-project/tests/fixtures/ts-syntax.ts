// NodeNext-style `.js` specifier backed by `user.ts`.
import { getUser } from '../service/user.js';

const Color = { Red: 0, Blue: 1 } as const;

class Service {
  private readonly name: string;

  constructor(name: string) {
    this.name = name;
  }

  get() {
    return this.name;
  }
}

export const get = async () => ({
  result: `${Color.Blue}-${new Service('svc').get()}-${getUser().name}`,
});
