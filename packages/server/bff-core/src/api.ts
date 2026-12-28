import 'reflect-metadata';
import compose from 'koa-compose';
import type {
  ApiRunner,
  ArrayToObject,
  ExecuteHelper,
  ExtractInputType,
  ExtractOuputType,
  MaybeAsync,
  MetadataHelper,
  Operator,
} from './types';
import { HANDLER_WITH_META, validateFunction } from './utils';

type NextFunction = () => void;

export function Api<
  Operators extends Operator<any, any>[],
  Res extends MaybeAsync<any>,
>(
  ...args: [
    ...operators: Operators,
    handler: (arg: ArrayToObject<ExtractOuputType<Operators>>) => Res,
  ]
): ApiRunner<
  ExtractInputType<Operators> extends void[]
    ? void
    : ArrayToObject<ExtractInputType<Operators>>,
  Res
> {
  const handler = args.pop() as (arg: T) => Res;
  validateFunction(handler, 'Apihandler');

  const operators = args as Operator<any, any>[];
  const metadataHelper: MetadataHelper = {
    getMetadata(key: any) {
      return Reflect.getMetadata(key, runner);
    },
    setMetadata(key: any, value: any) {
      return Reflect.defineMetadata(key, value, runner);
    },
  };

  for (const operator of operators) {
    operator.metadata?.(metadataHelper);
  }

  // The operator order belongs to the API. Only the data belongs to a request.
  const stack = [
    ...operators.flatMap(operator => operator.validate ?? []),
    ...operators.flatMap(operator => operator.execute ?? []),
  ];
  type T = ArrayToObject<ExtractOuputType<Operators>>;
  stack.push(async (helper: ExecuteHelper<T>, next: NextFunction) => {
    helper.result = await handler(helper.inputs);
    return next();
  });
  const execute = compose(stack);

  function runner(inputs?: unknown) {
    const context: ExecuteHelper<unknown> = { result: null, inputs };
    return execute(context).then(() => context.result);
  }

  runner[HANDLER_WITH_META] = true;

  return runner;
}
