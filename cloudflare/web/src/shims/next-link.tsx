import type { ComponentProps } from 'react';
import { Link as RouterLink } from 'react-router';

type LinkProps = Omit<ComponentProps<'a'>, 'href'> & { href: string };

/** `next/link`の代わり。共有componentが使う`href`(文字列)と`<a>`の属性だけを受ける。 */
export default function Link({ href, ...props }: LinkProps) {
  return <RouterLink to={href} {...props} />;
}
