import { deploy } from '../../src/commands/deploy';

const plugin = { name: '@example/site/plugin' };
const createMockAPI = () => {
  const onBeforeDeploy = { call: rstest.fn() };
  const deployHook = { call: rstest.fn() };
  const onAfterDeploy = { call: rstest.fn() };
  const internalServerPlugins = {
    call: rstest.fn().mockResolvedValue({
      plugins: [plugin, { name: 'another/application' }],
    }),
  };
  const api = {
    getAppContext: rstest.fn(() => ({ metaName: '@example/site' })),
    updateAppContext: rstest.fn(),
    getHooks: rstest.fn(() => ({
      onBeforeDeploy,
      deploy: deployHook,
      onAfterDeploy,
      _internalServerPlugins: internalServerPlugins,
    })),
  };

  return {
    api,
    hooks: {
      onBeforeDeploy,
      deploy: deployHook,
      onAfterDeploy,
      internalServerPlugins,
    },
  };
};

describe('command deploy', () => {
  it('loads server plugins before invoking deploy hooks', async () => {
    const { api, hooks } = createMockAPI();
    const options = { config: 'modern.config.ts' };

    await deploy(api as never, options);

    expect(hooks.internalServerPlugins.call).toHaveBeenCalledWith({
      plugins: [],
    });
    expect(api.updateAppContext).toHaveBeenCalledTimes(1);
    expect(api.updateAppContext).toHaveBeenCalledWith({
      serverPlugins: [plugin],
    });
    expect(hooks.internalServerPlugins.call).toHaveBeenCalledTimes(1);
    expect(hooks.onBeforeDeploy.call).toHaveBeenCalledTimes(1);
    expect(hooks.onBeforeDeploy.call).toHaveBeenCalledWith(options);
    expect(hooks.deploy.call).toHaveBeenCalledTimes(1);
    expect(hooks.onAfterDeploy.call).toHaveBeenCalledTimes(1);
    expect(hooks.onAfterDeploy.call).toHaveBeenCalledWith(options);
    expect(api.updateAppContext).toHaveBeenCalledBefore(
      hooks.onBeforeDeploy.call,
    );
    expect(hooks.onBeforeDeploy.call).toHaveBeenCalledBefore(hooks.deploy.call);
    expect(hooks.deploy.call).toHaveBeenCalledBefore(hooks.onAfterDeploy.call);
  });

  it('stops the lifecycle when a deploy hook fails', async () => {
    const { api, hooks } = createMockAPI();
    hooks.deploy.call.mockRejectedValueOnce(new Error('deploy failed'));

    await expect(deploy(api as never)).rejects.toThrow('deploy failed');

    expect(hooks.onBeforeDeploy.call).toHaveBeenCalledTimes(1);
    expect(hooks.deploy.call).toHaveBeenCalledTimes(1);
    expect(hooks.onAfterDeploy.call).not.toHaveBeenCalled();
  });

  it('does not start publication when server plugin discovery rejects', () => {
    const { api, hooks } = createMockAPI();
    hooks.internalServerPlugins.call.mockRejectedValueOnce(
      new Error('plugin discovery failed'),
    );
    return expect(deploy(api as never))
      .rejects.toThrow('plugin discovery failed')
      .then(() => {
        expect(api.updateAppContext).not.toHaveBeenCalled();
        expect(hooks.onBeforeDeploy.call).not.toHaveBeenCalled();
        expect(hooks.deploy.call).not.toHaveBeenCalled();
        expect(hooks.onAfterDeploy.call).not.toHaveBeenCalled();
      });
  });
});
