import type { LoaderFunctionArgs } from '@modern-js/runtime/router';
import { getPost } from '../../../../shared/posts';

export const loader = ({ params }: LoaderFunctionArgs) => {
  const post = getPost(params['slug']);
  if (post === undefined) {
    throw new Response('Article not found', { status: 404 });
  }

  const imagePath = __OG_IMAGE_PATHS__[post.slug];
  if (imagePath === undefined) {
    throw new Error(`Missing share image for ${post.slug}`);
  }
  const siteUrl = process.env['SITE_URL'];
  return {
    post,
    canonicalUrl: new URL(`/posts/${post.slug}`, siteUrl).href,
    imageUrl: new URL(imagePath, siteUrl).href,
  };
};
