import { Component, inject } from '@angular/core';
import { RouterLink, RouterOutlet } from '@angular/router';
import { MemberSession } from './member-session';
import pkg from '../../package.json';
import { CONTACT_EMAIL } from './site-config';

@Component({
  imports: [RouterOutlet, RouterLink],
  selector: 'app-root',
  styleUrl: './app.css',
  templateUrl: './app.html',
})
export class App {
  protected readonly session = inject(MemberSession);
  protected readonly contactEmail = CONTACT_EMAIL;
  protected readonly year = new Date().getFullYear();
  protected readonly version = pkg.version;
}
