import { getRequestUrl } from '../src/cli/createRequest';
import { DIRECT_PARAM, LOADER_ID_PARAM } from '../src/common/constants';

describe('getRequestUrl', () => {
  test('an absent optional router param does not change a matched path', () => {
    const request = new Request('http://localhost:8080/three/:id/profile');
    const params = { id: 'a/b', tab: undefined };
    const url = getRequestUrl({ params, request, routeId: 'profile' });
    expect(url.pathname).toBe('/three/a%2Fb/profile');
    expect(url.searchParams.get(LOADER_ID_PARAM)).toBe('profile');
  });

  test('a missing required path parameter still fails', () => {
    const request = new Request('http://localhost:8080/three/:id/profile');
    expect(() =>
      getRequestUrl({ params: { id: undefined }, request, routeId: 'profile' }),
    ).toThrow(/Missing parameters: id/);
  });

  test('support params', () => {
    const request = new Request('http://localhost:8080/three/:id/profile');
    const routeId = `user/profile/layout`;
    const params = {
      id: '1234',
    };
    const url = getRequestUrl({ params, request, routeId });
    expect(url.href).toEqual(
      `http://localhost:8080/three/1234/profile?${LOADER_ID_PARAM}=${encodeURIComponent(
        'user/profile/layout',
      )}&${DIRECT_PARAM}=true`,
    );
  });
});
