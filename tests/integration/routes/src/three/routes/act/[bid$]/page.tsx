import { useParams } from '@modern-js/runtime/router';

const Page = () => {
  const { bid } = useParams<'bid'>();
  const title = Boolean(bid) ? `Activity ${bid}` : 'All activities';
  return <h1 className="act">{title}</h1>;
};

export default Page;
