import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { App } from './app';
import { MemberSession } from './member-session';

describe('App', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [provideRouter([])],
    }).compileComponents();
  });

  it('should create the app', () => {
    const fixture = TestBed.createComponent(App);
    expect(fixture.componentInstance).toBeTruthy();
  });

  it('should render a router outlet', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('router-outlet')).toBeTruthy();
  });

  it('should render the lodge header and contact footer', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('header img')?.getAttribute('alt')).toBe(
      'Occoneechee Lodge #104 Online Registration',
    );
    expect(compiled.querySelector('a[href="mailto:registration@lodge104.net"]')).toBeTruthy();
    expect(compiled.querySelector('a[href="mailto:registration@lodge104.com"]')).toBeNull();
    expect(
      compiled.querySelector('a[href="https://lodge104.net/registration/refunds/"]'),
    ).toBeTruthy();
  });

  it('shows "Look up a different member" in the header only after a lookup, and clears the session', async () => {
    const session = TestBed.inject(MemberSession);
    session.clear();
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('header')?.textContent).not.toContain('Look up a different member');

    session.set('token', 'Pat', 'ACCOUNT_ACTIVE', null);
    fixture.detectChanges();
    const link = [...el.querySelectorAll<HTMLAnchorElement>('header a')].find((a) =>
      a.textContent?.includes('Look up a different member'),
    )!;
    expect(link).toBeTruthy();
    link.click();
    expect(session.lookupToken()).toBeNull();
  });
});
