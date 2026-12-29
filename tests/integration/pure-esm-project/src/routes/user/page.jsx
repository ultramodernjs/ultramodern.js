import { Link } from '@modern-js/runtime/router';

export default () => (
  <div>
    Hello User
    <Link to="/?name=modernjs" id="home-btn">
      To Home Page
    </Link>
  </div>
);
