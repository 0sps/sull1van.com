---
layout: post
title: "Creating Seanify, my streaming service"
date: 2026-11-30
tags: [tech]
published: false
---


## How I replaced Spotify with my homegrown alternative


### intro
I've always wanted to ditch my streaming services. Really every monthly subscription, becuase I have too many of them. Every year I'd try to do something to save: try out free trial memberships, pretend to be a student again to snag a discount, or ask friends to share logins. Well, after one [blog post a few months ago](https://news.ycombinator.com/item?id=46672713), I started aggressivly pursuing the goal of cutting off my subscription based apps.

First was my workout app, which turned out to be one of the most exciting projects I'd worked on in years (story for another day, though). I had so much fun doing it that I knew I could keep going and tackle something bigger. I thought that maybe I could do it with streaming. I started working on this in early February of 2026, and am proud to say that it blows the workout app out of the water. It's easily the coolest thing I've ever built.

### Inspiration

first off, i didn't even know this kind of thing was possible until I saw yet another hacker news article about making a locally hosted streaming alternative to spotify. The main issue was, how do we get our music?

The original article (which I will link if i find it) used something called Lidarr to search for music torrents, and navidrome for actually streaming the music files. The user only used it on their local computer, so their setup was pretty simple. Mine would have to be a little more complex. 

I needed a streaming service that could stream remotely, work on iOS *and* desktop, and could support streaming, offline downloads, music discovery, and downloading of new files. To start things off, I settled on using the same architecture as the guy in the blog post. Lidarr for finding and downloading music, navidrome for streaming them. I used a *lot* of AI to get it up and running, as there were countless API connections that I kept messing up. This was around the time that OpenClaw released, and personal chatbots that go through your entire computer to mess with things didn't really exist yet. Openclaw was the best there was. So betweem myself and openclaw, we got most of it up and running. 

This is a good first start, but there were two main problems: first, I didn't have a good solution for streaming it to my phone, and second, I was downloading music illegally.

the second one doesn't *really* sound like an issue until you learn that ISPs absolutely track that kind of thing, and i actually got my internet disconnected for torrenting. whatever

To fix the first issue, I started using this off the Shelf app called Amperfy on my iphone. once i was able to confirm it worked on my local network, I too became a Tailscale evangelist and set up my own tailnet. The set up worked decently well, and I could stream music to my phone.

The next thing I did was, I got hold of a new place to download music. I don't know what kinds of people read this article, so I will just say that you have to SEEK in your SOUL to find this place. if that wasn't clear enough, feel free to email me and i can share it with you. But it's not quarantine, it's just a file sharing app between computers. it's super chill and designed for music. I was actually able to connect this to a Telegram bot, and I set it up to where my Telegram bought Cohen query. It's API at any time to help download new music. I've actually found this to be pretty successful, such as when a new albums, get released, I can usually find them on the same day. And of course, helps support everybody, I reciprocate by sharing my entire library with anyone who wants it.


moreover, I switched my off the shelf app to another service. I found Shelv, a new app on the app store. Its great becuase it's open source, so you can download and bulid the code yourself. I downoaded it and got to work editing it with my agent.

